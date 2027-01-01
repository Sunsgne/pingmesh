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
        // 8 字节对齐控制缓冲 + read_unaligned 避免对非对齐指针解引用的 UB
        let mut ctrl = [0u64; 16];
        let mut msg: libc::msghdr = unsafe { mem::zeroed() };
        msg.msg_iov = &mut iov;
        msg.msg_iovlen = 1 as _;
        msg.msg_control = ctrl.as_mut_ptr() as *mut c_void;
        msg.msg_controllen = mem::size_of_val(&ctrl) as _;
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
                    let ts = std::ptr::read_unaligned(data);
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
    if ihl < 20 || buf.len() < ihl + 8 + MIN_PAYLOAD {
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

/// 打不开 raw socket 时返回 None: 进程以非零码退出, 由 Go 侧回退到内置探测器, 不会误记成全网丢包
fn run(job: &Job) -> Option<Output> {
    let n = job.targets.len();
    let count = job.count;
    let mut rtts = vec![vec![-1.0f64; count]; n];
    if n == 0 || count == 0 {
        return Some(Output { rtts });
    }

    let addrs: Vec<Option<libc::sockaddr_in>> = job
        .targets
        .iter()
        .map(|t| t.parse::<Ipv4Addr>().ok().map(sockaddr_for))
        .collect();

    let sock = Socket::open().ok()?;
    // 用完整的低 16 位: 相邻 pid 也不会撞号。再配合发送时刻校验, 前后两轮重叠时互不串包
    let id: u16 = unsafe { libc::getpid() } as u16;
    let round_start_ns = now_ns(libc::CLOCK_REALTIME);
    let timeout_ns = job.timeout_ms * 1_000_000;
    let slot_ns = job.slot_us * 1_000;
    let size = job.size;

    let mut rbuf = [0u8; 1600];
    let mut received: usize = 0;
    let mut drain = |rtts: &mut Vec<Vec<f64>>, recvd: &mut usize| {
        while let Some((len, rx_ns)) = sock.recv_stamped(&mut rbuf) {
            if let Some((ti, pi, tx_ns)) = parse_reply(&rbuf[..len], id, n, count) {
                if tx_ns >= round_start_ns && rx_ns >= tx_ns {
                    let ms = (rx_ns - tx_ns) as f64 / 1_000_000.0;
                    if ms * 1_000_000.0 <= timeout_ns as f64 && rtts[ti][pi] < 0.0 {
                        rtts[ti][pi] = ms;
                        *recvd += 1;
                    }
                }
            }
        }
    };

    let start_mono = now_ns(libc::CLOCK_MONOTONIC);
    let mut k: u64 = 0;
    let mut sent_valid: usize = 0;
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
                if sock.sendto(&pkt, addr) > 0 {
                    sent_valid += 1;
                    last_send_mono = now_ns(libc::CLOCK_MONOTONIC);
                }
            }
            drain(&mut rtts, &mut received);
        }
    }

    // 末包发出后最多再等一个 timeout, 期间持续排空; 所有已发包均已收到唯一回包时立即提前结束(零精度损失)
    let deadline = last_send_mono + timeout_ns;
    loop {
        drain(&mut rtts, &mut received);
        if received >= sent_valid {
            break;
        }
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
    drain(&mut rtts, &mut received);

    Some(Output { rtts })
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
    let out = match run(&job) {
        Some(o) => o,
        None => std::process::exit(3),
    };
    let body = match serde_json::to_string(&out) {
        Ok(b) => b,
        Err(_) => std::process::exit(2),
    };
    let _ = std::io::stdout().write_all(body.as_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wrap_ipv4(icmp: &[u8], ihl_words: u8) -> Vec<u8> {
        let ihl = (ihl_words as usize) * 4;
        let mut pkt = vec![0u8; ihl + icmp.len()];
        pkt[0] = (4 << 4) | (ihl_words & 0x0f);
        pkt[9] = 1; // ICMP
        pkt[ihl..].copy_from_slice(icmp);
        pkt
    }

    fn to_echo_reply(req: &[u8]) -> Vec<u8> {
        let mut r = req.to_vec();
        r[0] = 0; // Echo Reply
        r[2] = 0;
        r[3] = 0;
        let cs = checksum(&r);
        r[2] = (cs >> 8) as u8;
        r[3] = (cs & 0xff) as u8;
        r
    }

    #[test]
    fn checksum_rfc1071_verifies_to_zero() {
        let even = [0x08u8, 0x00, 0x00, 0x00, 0x12, 0x34, 0x00, 0x01];
        let cs = checksum(&even);
        let mut with_cs = even;
        with_cs[2] = (cs >> 8) as u8;
        with_cs[3] = (cs & 0xff) as u8;
        assert_eq!(checksum(&with_cs), 0);

        // 奇数长度也应正确折叠
        let odd = [0x08u8, 0x00, 0x00, 0x00, 0x12, 0x34, 0xab];
        let cs_odd = checksum(&odd);
        let mut with_cs_odd = odd;
        with_cs_odd[2] = (cs_odd >> 8) as u8;
        with_cs_odd[3] = (cs_odd & 0xff) as u8;
        assert_eq!(checksum(&with_cs_odd), 0);
    }

    #[test]
    fn build_echo_clamps_payload_and_sets_checksum() {
        let small = build_echo(0x1234, 1, 123456789, 2, 3, 4);
        assert_eq!(small.len(), 8 + MIN_PAYLOAD);
        assert_eq!(checksum(&small), 0);

        let huge = build_echo(0x1234, 2, 987654321, 0, 0, 9999);
        assert_eq!(huge.len(), 8 + MAX_PAYLOAD);
        assert_eq!(checksum(&huge), 0);
    }

    #[test]
    fn parse_reply_roundtrip_and_ip_options() {
        let tx_ns = 1_733_456_789_123_456_789u64;
        let req = build_echo(0x2345, 7, tx_ns, 5, 11, 56);
        let rep = to_echo_reply(&req);

        // 标准 20 字节 IPv4 头
        let wire = wrap_ipv4(&rep, 5);
        assert_eq!(parse_reply(&wire, 0x2345, 10, 20), Some((5, 11, tx_ns)));

        // 带 IP options 的 28 字节 IPv4 头 (ihl=7)
        let wire_opt = wrap_ipv4(&rep, 7);
        assert_eq!(parse_reply(&wire_opt, 0x2345, 10, 20), Some((5, 11, tx_ns)));
    }

    #[test]
    fn parse_reply_rejects_invalid_packets() {
        let req = build_echo(0x1111, 1, 999, 1, 2, 56);
        let rep = to_echo_reply(&req);

        // Echo Request (type=8) 而非 Reply (type=0)
        assert_eq!(parse_reply(&wrap_ipv4(&req, 5), 0x1111, 4, 4), None);

        // ID 不匹配(避免与其他进程 ICMP 串包)
        assert_eq!(parse_reply(&wrap_ipv4(&rep, 5), 0x2222, 4, 4), None);

        // 越界 ti 或 pi
        assert_eq!(parse_reply(&wrap_ipv4(&rep, 5), 0x1111, 1, 4), None);
        assert_eq!(parse_reply(&wrap_ipv4(&rep, 5), 0x1111, 4, 2), None);

        // 魔数被破坏
        let mut bad_magic = rep.clone();
        bad_magic[8 + 12] ^= 0xff;
        assert_eq!(parse_reply(&wrap_ipv4(&bad_magic, 5), 0x1111, 4, 4), None);

        // 截断包与非法 IHL (<20 字节)
        assert_eq!(parse_reply(&[0u8; 10], 0x1111, 4, 4), None);
        assert_eq!(parse_reply(&wrap_ipv4(&rep[..12], 5), 0x1111, 4, 4), None);
        let mut zero_ihl = wrap_ipv4(&rep, 5);
        zero_ihl[0] = 0x40; // ihl=0
        assert_eq!(parse_reply(&zero_ihl, 0x1111, 4, 4), None);
    }

    #[test]
    fn run_handles_empty_job_without_socket() {
        let job = Job {
            count: 0,
            slot_us: 1000,
            timeout_ms: 100,
            size: 56,
            targets: vec!["127.0.0.1".into()],
        };
        let out = run(&job).expect("raw socket");
        assert_eq!(out.rtts.len(), 1);
        assert!(out.rtts[0].is_empty());

        let empty = Job {
            count: 3,
            slot_us: 1000,
            timeout_ms: 100,
            size: 56,
            targets: vec![],
        };
        assert!(run(&empty).expect("raw socket").rtts.is_empty());
    }
}

