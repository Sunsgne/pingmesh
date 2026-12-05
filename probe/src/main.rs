//! pmprobe — PingMesh 高精度 ICMP 探测引擎(sidecar)。
//!
//! 设计目标(对标业界顶尖主动探测):
//!   - 内核接收时间戳(SO_TIMESTAMPNS): RTT 取自内核收包时刻, 不受用户态调度/GC 抖动污染。
//!   - 无状态关联: 发送时刻、目标索引、包序与魔数全部写进 echo 载荷并被对端回显,
//!     收包侧直接从回显载荷还原, 无需 in-flight 映射, 也不会和本机其它 ICMP 串扰。
//!   - 绝对时刻节拍发送(clock_nanosleep TIMER_ABSTIME): 均匀铺开发包, 不积累漂移、不产生微突发。
//!   - 单线程测量回路、Rust 无 GC: 任何一次 STW 都不会把一次 RTT 采样拉高。
//!
//! IPC 契约(与 Go 侧对接, 一轮一次, 保证可回退):
//!   stdin : {"count":N,"slot_us":U,"timeout_ms":T,"size":S,"targets":["ip",...]}
//!   stdout: {"rtts":[[f64;count];targets]}   // 单位 ms, -1 表示该包丢失
//!
//! 退出码非 0 或 stdout 非法 JSON 时, Go 侧自动回退到内置 Go 探测器。

use std::io::{Read, Write};
use std::mem;
use std::net::Ipv4Addr;
use std::os::raw::c_void;

use serde::{Deserialize, Serialize};

const PAYLOAD_MAGIC: u32 = 0x5A454E4C; // "ZENL"
const MIN_PAYLOAD: usize = 16; // tx_ns(8) + ti(2) + pi(2) + magic(4)
const MAX_PAYLOAD: usize = 1472;

#[derive(Deserialize)]
struct Job {
    count: usize,
    slot_us: u64,
    timeout_ms: u64,
    size: usize,
    targets: Vec<String>,
}

#[derive(Serialize)]
struct Output {
    rtts: Vec<Vec<f64>>,
}

fn now_ns(clock: libc::clockid_t) -> u64 {
    let mut ts: libc::timespec = unsafe { mem::zeroed() };
    unsafe { libc::clock_gettime(clock, &mut ts) };
    (ts.tv_sec as u64) * 1_000_000_000 + (ts.tv_nsec as u64)
}

fn sleep_until_mono(deadline_ns: u64) {
    let ts = libc::timespec {
        tv_sec: (deadline_ns / 1_000_000_000) as _,
        tv_nsec: (deadline_ns % 1_000_000_000) as _,
    };
    unsafe {
        libc::clock_nanosleep(
            libc::CLOCK_MONOTONIC,
            libc::TIMER_ABSTIME,
            &ts,
            std::ptr::null_mut(),
        );
    }
}

/// 标准 Internet 校验和(RFC 1071)。
fn checksum(data: &[u8]) -> u16 {
    let mut sum: u32 = 0;
    let mut i = 0;
    while i + 1 < data.len() {
        sum += ((data[i] as u32) << 8) | (data[i + 1] as u32);
        i += 2;
    }
    if i < data.len() {
        sum += (data[i] as u32) << 8;
    }
    while (sum >> 16) != 0 {
        sum = (sum & 0xffff) + (sum >> 16);
    }
    !(sum as u16)
}

fn build_echo(id: u16, seq: u16, tx_ns: u64, ti: u16, pi: u16, size: usize) -> Vec<u8> {
    let plen = size.clamp(MIN_PAYLOAD, MAX_PAYLOAD);
    let mut pkt = vec![0u8; 8 + plen];
    pkt[0] = 8; // ICMP Echo Request
    pkt[1] = 0;
    // checksum (2,3) 先置 0
    pkt[4] = (id >> 8) as u8;
    pkt[5] = (id & 0xff) as u8;
    pkt[6] = (seq >> 8) as u8;
    pkt[7] = (seq & 0xff) as u8;
    let p = &mut pkt[8..];
    p[0..8].copy_from_slice(&tx_ns.to_le_bytes());
    p[8..10].copy_from_slice(&ti.to_le_bytes());
    p[10..12].copy_from_slice(&pi.to_le_bytes());
    p[12..16].copy_from_slice(&PAYLOAD_MAGIC.to_le_bytes());
    // 其余填充字节保持 0
    let cs = checksum(&pkt);
    pkt[2] = (cs >> 8) as u8;
    pkt[3] = (cs & 0xff) as u8;
    pkt
}

fn sockaddr_for(ip: Ipv4Addr) -> libc::sockaddr_in {
    let mut a: libc::sockaddr_in = unsafe { mem::zeroed() };
    a.sin_family = libc::AF_INET as libc::sa_family_t;
    a.sin_addr.s_addr = u32::from_ne_bytes(ip.octets());
    a
}

struct Socket {
    fd: i32,
}

impl Socket {
    fn open() -> std::io::Result<Socket> {
        let fd = unsafe { libc::socket(libc::AF_INET, libc::SOCK_RAW, libc::IPPROTO_ICMP) };
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let s = Socket { fd };
        s.set_int(libc::SOL_SOCKET, libc::SO_RCVBUF, 8 << 20);
        s.set_int(libc::SOL_SOCKET, libc::SO_SNDBUF, 1 << 20);
        // 内核收包时间戳(CLOCK_REALTIME 纳秒)
        s.set_int(libc::SOL_SOCKET, libc::SO_TIMESTAMPNS, 1);
        // 非阻塞: 发送节拍之间做非阻塞排空
        unsafe {
            let fl = libc::fcntl(fd, libc::F_GETFL);
            libc::fcntl(fd, libc::F_SETFL, fl | libc::O_NONBLOCK);
        }
        Ok(s)
    }

    fn set_int(&self, level: i32, name: i32, val: i32) {
        unsafe {
            libc::setsockopt(
                self.fd,
                level,
                name,
                &val as *const i32 as *const c_void,
                mem::size_of::<i32>() as libc::socklen_t,
            );
        }
    }

    fn sendto(&self, pkt: &[u8], addr: &libc::sockaddr_in) -> isize {
        unsafe {
            libc::sendto(
                self.fd,
                pkt.as_ptr() as *const c_void,
                pkt.len(),
                0,
                addr as *const libc::sockaddr_in as *const libc::sockaddr,
                mem::size_of::<libc::sockaddr_in>() as libc::socklen_t,
            )
        }
    }

    /// 非阻塞收一包, 返回 (收到字节数写入 buf, 内核收包纳秒时间戳)。
    /// 无数据时返回 None。
    fn recv_stamped(&self, buf: &mut [u8]) -> Option<(usize, u64)> {
        let mut iov = libc::iovec {
            iov_base: buf.as_mut_ptr() as *mut c_void,
            iov_len: buf.len(),
        };
        let mut ctrl = [0u8; 128];
        let mut msg: libc::msghdr = unsafe { mem::zeroed() };
        msg.msg_iov = &mut iov;
        msg.msg_iovlen = 1 as _;
        msg.msg_control = ctrl.as_mut_ptr() as *mut c_void;
        msg.msg_controllen = ctrl.len() as _;
        let n = unsafe { libc::recvmsg(self.fd, &mut msg, 0) };
        if n <= 0 {
            return None;
        }
        let mut stamp = now_ns(libc::CLOCK_REALTIME);
        unsafe {
            let mut cmsg = libc::CMSG_FIRSTHDR(&msg);
            while !cmsg.is_null() {
                if (*cmsg).cmsg_level == libc::SOL_SOCKET
                    && (*cmsg).cmsg_type == libc::SCM_TIMESTAMPNS
                {
                    let data = libc::CMSG_DATA(cmsg) as *const libc::timespec;
                    let ts = *data;
                    stamp = (ts.tv_sec as u64) * 1_000_000_000 + (ts.tv_nsec as u64);
                    break;
                }
                cmsg = libc::CMSG_NXTHDR(&msg, cmsg);
            }
        }
        Some((n as usize, stamp))
    }
}

impl Drop for Socket {
    fn drop(&mut self) {
        unsafe { libc::close(self.fd) };
    }
}

/// 解析一条收到的 IP+ICMP 回包, 若是本进程发出的 echo reply 则还原 (ti, pi, tx_ns)。
fn parse_reply(buf: &[u8], want_id: u16, n: usize, count: usize) -> Option<(usize, usize, u64)> {
    if buf.len() < 20 {
        return None;
    }
    let ihl = ((buf[0] & 0x0f) as usize) * 4;
    if buf.len() < ihl + 8 + MIN_PAYLOAD {
        return None;
    }
    let icmp = &buf[ihl..];
    if icmp[0] != 0 {
        // 非 echo reply
        return None;
    }
    let id = ((icmp[4] as u16) << 8) | (icmp[5] as u16);
    if id != want_id {
        return None;
    }
    let p = &icmp[8..];
    let magic = u32::from_le_bytes([p[12], p[13], p[14], p[15]]);
    if magic != PAYLOAD_MAGIC {
        return None;
    }
    let tx_ns = u64::from_le_bytes([p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7]]);
    let ti = u16::from_le_bytes([p[8], p[9]]) as usize;
    let pi = u16::from_le_bytes([p[10], p[11]]) as usize;
    if ti >= n || pi >= count {
        return None;
    }
    Some((ti, pi, tx_ns))
}

fn run(job: &Job) -> Output {
    let n = job.targets.len();
    let count = job.count;
    let mut rtts = vec![vec![-1.0f64; count]; n];
    if n == 0 || count == 0 {
        return Output { rtts };
    }

    let addrs: Vec<Option<libc::sockaddr_in>> = job
        .targets
        .iter()
        .map(|t| t.parse::<Ipv4Addr>().ok().map(sockaddr_for))
        .collect();

    let sock = match Socket::open() {
        Ok(s) => s,
        Err(_) => return Output { rtts }, // 打不开 raw socket: 交回 Go 侧(全 -1 会被判为失败回退)
    };
    let id: u16 = ((unsafe { libc::getpid() } as u16) & 0x7fff) | 0x1;
    let timeout_ns = job.timeout_ms * 1_000_000;
    let slot_ns = job.slot_us * 1_000;
    let size = job.size;

    let mut rbuf = [0u8; 1600];
    let mut drain = |rtts: &mut Vec<Vec<f64>>| {
        while let Some((len, rx_ns)) = sock.recv_stamped(&mut rbuf) {
            if let Some((ti, pi, tx_ns)) = parse_reply(&rbuf[..len], id, n, count) {
                if rx_ns >= tx_ns {
                    let ms = (rx_ns - tx_ns) as f64 / 1_000_000.0;
                    if ms * 1_000_000.0 <= timeout_ns as f64 {
                        rtts[ti][pi] = ms;
                    }
                }
            }
        }
    };

    let start_mono = now_ns(libc::CLOCK_MONOTONIC);
    let mut k: u64 = 0;
    let mut last_send_mono = start_mono;
    // 轮主序(与 Go RunPingBatchPaced 一致): 外层包序, 内层目标
    for pi in 0..count {
        for ti in 0..n {
            if slot_ns > 0 {
                sleep_until_mono(start_mono + k * slot_ns);
            }
            k += 1;
            if let Some(addr) = &addrs[ti] {
                let tx_ns = now_ns(libc::CLOCK_REALTIME);
                let pkt = build_echo(id, (pi * n + ti) as u16, tx_ns, ti as u16, pi as u16, size);
                sock.sendto(&pkt, addr);
                last_send_mono = now_ns(libc::CLOCK_MONOTONIC);
            }
            drain(&mut rtts);
        }
    }

    // 末包发出后最多再等一个 timeout, 期间持续排空; 用 poll 让出 CPU
    let deadline = last_send_mono + timeout_ns;
    loop {
        drain(&mut rtts);
        let now = now_ns(libc::CLOCK_MONOTONIC);
        if now >= deadline {
            break;
        }
        let remain_ms = ((deadline - now) / 1_000_000).min(50) as i32;
        let mut pfd = libc::pollfd {
            fd: sock.fd,
            events: libc::POLLIN,
            revents: 0,
        };
        unsafe { libc::poll(&mut pfd, 1, remain_ms.max(1)) };
    }
    drain(&mut rtts);

    Output { rtts }
}

fn main() {
    let mut input = String::new();
    if std::io::stdin().read_to_string(&mut input).is_err() {
        std::process::exit(2);
    }
    let job: Job = match serde_json::from_str(&input) {
        Ok(j) => j,
        Err(_) => std::process::exit(2),
    };
    let out = run(&job);
    let body = match serde_json::to_string(&out) {
        Ok(b) => b,
        Err(_) => std::process::exit(2),
    };
    let _ = std::io::stdout().write_all(body.as_bytes());
}
