package nettools

import (
	"bytes"
	"errors"
	"net"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/net/icmp"
	"golang.org/x/net/ipv4"
)

// 共享 ICMP socket + 应答分发器。
// 全进程仅按源 IP 维护单个探测 socket，读循环按 (id,seq) 把应答派发给等待者。
// 每次探测使用独立的单次应答回调或独立 channel（不再把 channel 放回 sync.Pool），
// 避免超时回收与迟到回包并发写入导致的串包/假低延迟。

var (
	pingSeq uint32 // 全局自增, 生成唯一 (id,seq)

	// 预分配最大长度 payload 模板，发包时零分配直接切片
	basePayload = bytes.Repeat([]byte("ZENLENET-PingMesh!"), 1472/18+1)[:1472]

	// 按源IP维护探测 socket(""=系统默认路由), 支持多网口(公网/专线)分开探测
	socketsMu sync.Mutex
	sockets   = map[string]net.PacketConn{}

	pendingMu sync.Mutex
	pending   = map[uint64]pendingEntry{}
)

type pendingEntry struct {
	sentAt  time.Time
	ch      chan float64
	onReply func(rttMs float64)
}

func pingKey(id, seq int) uint64 {
	return uint64(uint16(id))<<16 | uint64(uint16(seq))
}

func nextICMPIdSeq() (id, sq int, key uint64) {
	v := atomic.AddUint32(&pingSeq, 1)
	id = int(uint16(v>>16)) | 0x1
	sq = int(uint16(v))
	key = pingKey(id, sq)
	return
}

func clampPayloadSize(size int) int {
	if size < 8 {
		return 8
	}
	if size > 1472 {
		return 1472
	}
	return size
}

// getPingSocket 获取(或创建)绑定到指定源IP的探测 socket
func getPingSocket(src string) (net.PacketConn, error) {
	socketsMu.Lock()
	defer socketsMu.Unlock()
	if c, ok := sockets[src]; ok {
		return c, nil
	}
	bind := "0.0.0.0"
	if src != "" {
		bind = src
	}
	conn, err := net.ListenPacket("ip4:icmp", bind)
	if err != nil {
		return nil, err
	}
	// 放大收发缓冲, 全网状高 pps 时避免 socket 队列溢出被内核丢掉回包(表现为齐丢)
	if sc, ok := conn.(syscall.Conn); ok {
		if rc, err := sc.SyscallConn(); err == nil {
			_ = rc.Control(func(fd uintptr) {
				_ = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_RCVBUF, 4<<20)
				_ = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_SNDBUF, 1<<20)
			})
		}
	}
	sockets[src] = conn
	// 双读循环: 降低单读协程被调度饿死时整批 in-flight 同时超时的概率
	go pingReadLoop(src, conn)
	go pingReadLoop(src, conn)
	return conn, nil
}

func pingReadLoop(src string, conn net.PacketConn) {
	buf := make([]byte, 1600)
	for {
		n, _, err := conn.ReadFrom(buf)
		recvAt := time.Now()
		if err != nil {
			if ne, ok := err.(net.Error); ok && ne.Temporary() {
				continue
			}
			// socket 已失效: 从缓存摘掉并关闭, 下一次探测会重建; 否则节点会一直报 100% 丢包直到重启
			socketsMu.Lock()
			if sockets[src] == conn {
				delete(sockets, src)
				conn.Close()
			}
			socketsMu.Unlock()
			return
		}
		msg, err := icmp.ParseMessage(1, buf[:n])
		if err != nil || msg.Type != ipv4.ICMPTypeEchoReply {
			continue
		}
		rply, ok := msg.Body.(*icmp.Echo)
		if !ok {
			continue
		}
		key := pingKey(rply.ID, rply.Seq)
		pendingMu.Lock()
		ent, exists := pending[key]
		if exists {
			delete(pending, key)
		}
		pendingMu.Unlock()
		if !exists {
			continue
		}
		rttMs := float64(recvAt.Sub(ent.sentAt).Nanoseconds()) / 1e6
		if ent.onReply != nil {
			ent.onReply(rttMs)
		} else if ent.ch != nil {
			select {
			case ent.ch <- rttMs:
			default:
			}
		}
	}
}

// RunPing 发送一个 ICMP echo 并等待应答, 返回毫秒级延迟。
// 保持旧签名兼容; seq 参数仅作参考, 内部使用全局唯一序号防串包。
func RunPing(IpAddr *net.IPAddr, maxrtt time.Duration, maxttl int, seq int) (float64, error) {
	return RunPingSize(IpAddr, maxrtt, 56)
}

// RunPingSize 指定 payload 大小(字节)的探测
func RunPingSize(IpAddr *net.IPAddr, maxrtt time.Duration, size int) (float64, error) {
	return RunPingFrom(IpAddr, maxrtt, size, "")
}

// RunPingFrom 指定源IP的探测: 双网口机器(公网口/专线口)可按链路
// 强制从对应网口发包, 实现两条路径分开监控。srcip 为空走系统默认路由。
func RunPingFrom(IpAddr *net.IPAddr, maxrtt time.Duration, size int, srcip string) (float64, error) {
	conn, err := getPingSocket(srcip)
	if err != nil {
		return 0, err
	}
	size = clampPayloadSize(size)
	id, sq, key := nextICMPIdSeq()
	msg := icmp.Message{
		Type: ipv4.ICMPTypeEcho,
		Code: 0,
		Body: &icmp.Echo{ID: id, Seq: sq, Data: basePayload[:size]},
	}
	wire, err := msg.Marshal(nil)
	if err != nil {
		return 0, err
	}

	ch := make(chan float64, 1)
	pendingMu.Lock()
	pending[key] = pendingEntry{sentAt: time.Now(), ch: ch}
	pendingMu.Unlock()

	if _, err := conn.WriteTo(wire, IpAddr); err != nil {
		pendingMu.Lock()
		delete(pending, key)
		pendingMu.Unlock()
		return 0, err
	}
	timer := time.NewTimer(maxrtt)
	defer timer.Stop()
	select {
	case rtt := <-ch:
		return rtt, nil
	case <-timer.C:
		pendingMu.Lock()
		delete(pending, key)
		pendingMu.Unlock()
		return 0, errors.New("timeout")
	}
}

// RunPingBatchPaced 单协程按节拍轮转发包 + 共享收包回调，消除每包创建 goroutine 与 Timer 的开销。
// 对每个目标发送 count 个包，每两个包间隔 slot，单包超过 timeout 视为丢包(-1)。
func RunPingBatchPaced(ips []*net.IPAddr, count int, slot, timeout time.Duration, size int) [][]float64 {
	n := len(ips)
	rtts := make([][]float64, n)
	for i := 0; i < n; i++ {
		rtts[i] = make([]float64, count)
		for j := 0; j < count; j++ {
			rtts[i][j] = -1
		}
	}
	if n == 0 || count <= 0 {
		return rtts
	}
	conn, err := getPingSocket("")
	if err != nil {
		return rtts
	}
	size = clampPayloadSize(size)
	payload := basePayload[:size]
	maxRttMs := float64(timeout.Nanoseconds()) / 1e6

	type sentMeta struct {
		key uint64
	}
	sentKeys := make([]sentMeta, 0, n*count)
	var inflight int64
	doneCh := make(chan struct{}, 1)
	var rttMu sync.Mutex
	closed := false

	start := time.Now()
	k := 0
	for pi := 0; pi < count; pi++ {
		for ti := 0; ti < n; ti++ {
			if wait := time.Until(start.Add(time.Duration(k) * slot)); wait > 0 {
				time.Sleep(wait)
			}
			k++
			ip := ips[ti]
			if ip == nil {
				continue
			}
			id, sq, key := nextICMPIdSeq()
			msg := icmp.Message{
				Type: ipv4.ICMPTypeEcho,
				Code: 0,
				Body: &icmp.Echo{ID: id, Seq: sq, Data: payload},
			}
			wire, err := msg.Marshal(nil)
			if err != nil {
				continue
			}
			atomic.AddInt64(&inflight, 1)
			tIdx, pIdx := ti, pi
			pendingMu.Lock()
			pending[key] = pendingEntry{
				sentAt: time.Now(),
				onReply: func(rttMs float64) {
					if rttMs <= maxRttMs {
						rttMu.Lock()
						if !closed {
							rtts[tIdx][pIdx] = rttMs
						}
						rttMu.Unlock()
					}
					if atomic.AddInt64(&inflight, -1) == 0 {
						select {
						case doneCh <- struct{}{}:
						default:
						}
					}
				},
			}
			pendingMu.Unlock()
			if _, err := conn.WriteTo(wire, ip); err != nil {
				pendingMu.Lock()
				if _, still := pending[key]; still {
					delete(pending, key)
					atomic.AddInt64(&inflight, -1)
				}
				pendingMu.Unlock()
				continue
			}
			sentKeys = append(sentKeys, sentMeta{key: key})
		}
	}

	// 最后一个包发出后，最多等待一个 timeout；若全部包提前回齐立即结束
	if atomic.LoadInt64(&inflight) > 0 {
		timer := time.NewTimer(timeout)
		select {
		case <-doneCh:
		case <-timer.C:
		}
		timer.Stop()
	}

	// 清理本轮尚未收到回包的 pending 键，并置 closed 防止边界迟到回包与调用方读 rtts 竞态
	pendingMu.Lock()
	for _, s := range sentKeys {
		delete(pending, s.key)
	}
	pendingMu.Unlock()
	rttMu.Lock()
	closed = true
	rttMu.Unlock()

	return rtts
}
