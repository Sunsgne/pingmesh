package funcs

import (
	"hash/fnv"
	"math"
	"net"
	"strconv"
	"sync"
	"time"

	"github.com/cihub/seelog"
	"github.com/zenlenet/pingmesh/src/g"
	"github.com/zenlenet/pingmesh/src/nettools"
	"github.com/zenlenet/pingmesh/src/tsdb"
	_ "modernc.org/sqlite"
)

// 一轮探测在有丢包时可能超过 10 秒(末尾的包要等满超时)。允许最多两轮重叠,
// 否则下一轮会被整轮跳过, 恰好在出现丢包时丢样本。共享 ICMP socket 按 (id, seq) 区分回包, 重叠是安全的。
var pingSlots = make(chan struct{}, 2)

// 单轮探测的最大并发目标数
const maxConcurrentTargets = 256

// engineLogOnce 仅在首次成功启用外置引擎时打一条 Info, 避免每轮刷屏
var engineLogOnce sync.Once

func Ping() {
	start := time.Now()
	select {
	case pingSlots <- struct{}{}:
	default:
		seelog.Info("[func:Ping] two cycles still running, skip this tick")
		return
	}
	defer func() { <-pingSlots }()

	self := g.SnapshotSelfCfg()
	targets := self.Ping
	if len(targets) == 0 {
		go StartAlert()
		return
	}

	// 节点间错峰: 各 agent 按 Addr 哈希错开启动, 避免整网在同一秒打满对端 ICMP 回复配额
	if off := nodePhaseOffset(); off > 0 {
		time.Sleep(off)
	}

	var batch []targetResult
	usedRust := false
	if canPaceUniform(targets) {
		batch, usedRust = pingCyclePaced(targets)
	} else {
		batch = pingCycleParallel(targets)
	}
	PingStorageBatch(batch, start)
	publishProbeSnapshot(batch, time.Since(start), usedRust)
	go StartAlert()
}

type targetResult struct {
	Addr string
	Stat g.PingSt
}

// publishProbeSnapshot 把最近一轮探测结果写入自观测快照, 供 /metrics 读取。
// engineActive 反映本轮实际是否使用了外置 Rust 引擎(而非仅检查二进制文件存在)。
func publishProbeSnapshot(batch []targetResult, cycle time.Duration, engineActive bool) {
	results := make([]g.ProbeResult, 0, len(batch))
	for _, r := range batch {
		results = append(results, g.ProbeResult{Target: r.Addr, St: r.Stat})
	}
	g.SetProbeSnapshot(g.ProbeSnapshot{
		At:           time.Now(),
		CycleSeconds: cycle.Seconds(),
		Targets:      len(batch),
		EngineActive: engineActive,
		Results:      results,
	})
}

// lossPercent 真实丢包率(保留两位小数), 避免 int 截断把 0.4%~0.9% 记成 0
func lossPercent(lost, sent int) float64 {
	if sent <= 0 {
		return 100
	}
	return math.Round(float64(lost)/float64(sent)*10000) / 100
}

// nodePhaseOffset 在周期余量内错开本节点启动时刻。
func nodePhaseOffset() time.Duration {
	interval, count, timeout, _ := probeParams()
	cycleMs := count*interval + timeout + 200
	spare := g.ProbeCycleMaxMs() - cycleMs
	if spare <= 0 {
		return 0
	}
	if spare > 800 {
		spare = 800
	}
	h := fnv.New32a()
	g.CfgLock.RLock()
	selfAddr := g.Cfg.Addr
	g.CfgLock.RUnlock()
	_, _ = h.Write([]byte(selfAddr))
	return time.Duration(h.Sum32()%uint32(spare)) * time.Millisecond
}

// canPaceUniform 全部目标共用同一套全局探测参数时可走平滑轮转发包
func canPaceUniform(targets []string) bool {
	if len(targets) <= 1 {
		return true
	}
	baseI, baseC, baseT, baseS := probeParams()
	for _, addr := range targets {
		i, c, t, s, src := probeParamsFor(addr)
		if src != "" || i != baseI || c != baseC || t != baseT || s != baseS {
			return false
		}
	}
	return true
}

// pingCyclePaced 全目标轮转平滑发包:
// 每目标仍保持原 interval/count(测量精度不变), 但把「同一时刻对 N 个目标齐射」
// 摊成 interval/N 的均匀节拍, 显著降低本机突发与对端 icmp_msgs 限速误判丢包。
// 底层走单协程非阻塞发送 + 共享读协程回调，消除每包创建 goroutine 与 Timer 的 GC/调度压力。
func pingCyclePaced(targets []string) ([]targetResult, bool) {
	interval, count, timeout, size := probeParams()
	n := len(targets)
	ipaddrs := make([]*net.IPAddr, n)
	for i, addr := range targets {
		ip, err := net.ResolveIPAddr("ip", addr)
		if err != nil {
			seelog.Debug("[func:pingCyclePaced] ", addr, " unable to resolve")
			continue
		}
		ipaddrs[i] = ip
	}

	slot := time.Duration(interval) * time.Millisecond / time.Duration(n)
	if slot < time.Millisecond {
		slot = time.Millisecond
	}
	to := time.Duration(timeout) * time.Millisecond

	// 优先走外置高精度引擎(pmprobe, 内核时间戳); 不可用或本轮失败时无缝回退到内置 Go 探测器。
	engine := "go"
	rtts, ok := nettools.RunPingEngine(ipaddrs, count, slot, to, size)
	if ok {
		engine = "rust"
		engineLogOnce.Do(func() {
			bin, _ := nettools.EngineAvailable()
			seelog.Info("[func:pingCyclePaced] 启用外置高精度探测引擎 pmprobe: ", bin)
		})
	} else {
		rtts = nettools.RunPingBatchPaced(ipaddrs, count, slot, to, size)
	}

	batch := make([]targetResult, 0, n)
	for i, addr := range targets {
		batch = append(batch, targetResult{Addr: addr, Stat: finalizePingStat(rtts[i])})
	}
	seelog.Debug("[func:pingCyclePaced] paced ", n, " targets x ", count, " pkts, slot=", slot, " engine=", engine)
	return batch, engine == "rust"
}

// pingCycleParallel 链路级参数不一致时的回退: 每目标独立探测, 但仍做目标间相位错开
func pingCycleParallel(targets []string) []targetResult {
	var wg sync.WaitGroup
	sem := make(chan struct{}, maxConcurrentTargets)
	results := make(chan targetResult, len(targets))
	n := len(targets)
	for i, target := range targets {
		wg.Add(1)
		sem <- struct{}{}
		go func(idx int, addr string) {
			defer func() { <-sem; wg.Done() }()
			results <- targetResult{Addr: addr, Stat: PingTask(addr, idx, n)}
		}(i, target)
	}
	wg.Wait()
	close(results)
	batch := make([]targetResult, 0, n)
	for r := range results {
		batch = append(batch, r)
	}
	return batch
}

// probeParams 探测引擎参数(毫秒级); count 为当前10秒周期的发包数
func probeParams() (interval, count, timeout, size int) {
	g.CfgLock.RLock()
	interval = g.Cfg.Base["Pinginterval"]
	perMin := g.Cfg.Base["Pingcount"]
	timeout = g.Cfg.Base["Pingtimeout"]
	size = g.Cfg.Base["Pingsize"]
	g.CfgLock.RUnlock()
	if interval < 10 {
		interval = 3000
	}
	if perMin < 1 {
		perMin = 20
	}
	count = g.CyclePacketCount(interval, perMin)
	if timeout < 50 {
		timeout = 3000
	}
	if size < 24 {
		size = 56
	}
	return
}

// linkRule 该目标在本节点监测规则中的条目
func linkRule(addr string) map[string]string {
	self := g.SnapshotSelfCfg()
	for _, t := range self.Topology {
		if t["Addr"] == addr {
			return t
		}
	}
	return nil
}

// probeParamsFor 链路级探测参数: 在全局默认基础上应用该链路的覆盖值
func probeParamsFor(addr string) (interval, count, timeout, size int, srcip string) {
	interval, count, timeout, size = probeParams()
	perMin := g.GetBaseInt("Pingcount")
	t := linkRule(addr)
	if t == nil {
		return
	}
	srcip = t["Srcip"]
	ovr := func(key string, min, max int, def *int) {
		if v, err := strconv.Atoi(t[key]); err == nil && v >= min && v <= max {
			*def = v
		}
	}
	ovr("Pinterval", 10, 60000, &interval)
	if v, err := strconv.Atoi(t["Pcount"]); err == nil && v >= 1 && v <= 1000 {
		perMin = v
	}
	ovr("Ptimeout", 50, 10000, &timeout)
	ovr("Psize", 24, 1472, &size)
	count = g.CyclePacketCount(interval, perMin)
	return
}

// PingTask 对单个目标按配置的间隔/包数/超时/包长连续探测, 返回统计(含抖动)。
// targetIndex/targetCount 用于目标间相位错开(回退路径); 单目标探测可传 0,1。
func PingTask(addr string, targetIndex, targetCount int) g.PingSt {
	seelog.Debug("[func:PingTask] start ", addr)
	interval, count, timeout, size, srcip := probeParamsFor(addr)
	ipaddr, err := net.ResolveIPAddr("ip", addr)
	if err != nil {
		stat := g.PingSt{LossPk: 100}
		seelog.Debug("[func:PingTask] ", addr, " unable to resolve")
		return stat
	}
	if targetCount > 1 && targetIndex >= 0 {
		phase := time.Duration(targetIndex) * time.Duration(interval) * time.Millisecond / time.Duration(targetCount)
		if phase > 0 {
			time.Sleep(phase)
		}
	}
	// 按间隔节拍异步发包: 发送节奏不受超时影响,
	// 整轮耗时 ≈ (count-1)×interval + timeout, 丢包不会拖长周期导致跳轮断点
	rtts := make([]float64, count)
	var pwg sync.WaitGroup
	for i := 0; i < count; i++ {
		pwg.Add(1)
		go func(idx int) {
			defer pwg.Done()
			delay, err := nettools.RunPingFrom(ipaddr, time.Duration(timeout)*time.Millisecond, size, srcip)
			if err == nil {
				rtts[idx] = delay
			} else {
				rtts[idx] = -1
			}
		}(i)
		if i < count-1 {
			time.Sleep(time.Duration(interval) * time.Millisecond)
		}
	}
	pwg.Wait()
	stat := finalizePingStat(rtts)
	seelog.Debug("[func:PingTask] finish ", addr, " avg:", stat.AvgDelay, " loss:", stat.LossPk, " jitter:", stat.Jitter)
	return stat
}

func finalizePingStat(rtts []float64) g.PingSt {
	stat := g.PingSt{}
	stat.MinDelay = -1
	lossPK := 0
	prev := -1.0
	var jitterSum float64
	jitterCnt := 0
	for _, delay := range rtts {
		stat.SendPk++
		if delay >= 0 {
			stat.AvgDelay += delay
			if stat.MaxDelay < delay {
				stat.MaxDelay = delay
			}
			if stat.MinDelay == -1 || stat.MinDelay > delay {
				stat.MinDelay = delay
			}
			stat.RevcPk++
			if prev >= 0 {
				d := delay - prev
				if d < 0 {
					d = -d
				}
				jitterSum += d
				jitterCnt++
			}
			prev = delay
		} else {
			lossPK++
		}
	}
	stat.LossPk = lossPercent(lossPK, stat.SendPk)
	if stat.RevcPk > 0 {
		stat.AvgDelay = stat.AvgDelay / float64(stat.RevcPk)
	} else {
		stat.AvgDelay = 0.0
	}
	if jitterCnt > 0 {
		stat.Jitter = jitterSum / float64(jitterCnt)
	}
	return stat
}

// PingStorageBatch 单事务批量落库, 同一事务内累加 5 分钟汇总表。
// 按本轮开始时刻归入采样桶(而不是结束时刻), 超时较长的一轮不会落到下一个桶里。
func PingStorageBatch(batch []targetResult, start time.Time) {
	if len(batch) == 0 {
		return
	}
	if storeProbeSQL(batch, start) {
		storeProbeTSDB(batch, start)
	}
}

func storeProbeSQL(batch []targetResult, start time.Time) bool {
	logtime := g.ProbeLogTime(start)
	bucket := g.RollupBucket(start)
	g.DLock.Lock()
	defer g.DLock.Unlock()
	tx, err := g.Db.Begin()
	if err != nil {
		seelog.Error("[func:PingStorageBatch] Begin ", err)
		return false
	}
	// OR IGNORE: 聚簇表以 (target, logtime) 为主键, 同一时刻重复写入时只保留一条, 汇总也只累加一次
	stmt, err := tx.Prepare("INSERT OR IGNORE INTO pinglog (logtime, target, maxdelay, mindelay, avgdelay, sendpk, revcpk, losspk, jitter) values(?,?,?,?,?,?,?,?,?)")
	if err != nil {
		seelog.Error("[func:PingStorageBatch] Prepare ", err)
		tx.Rollback()
		return false
	}
	roll, err := tx.Prepare(g.RollupRowSQL)
	if err != nil {
		seelog.Error("[func:PingStorageBatch] Prepare rollup ", err)
		stmt.Close()
		tx.Rollback()
		return false
	}
	for _, r := range batch {
		res, err := stmt.Exec(logtime, r.Addr, r.Stat.MaxDelay, r.Stat.MinDelay, r.Stat.AvgDelay, r.Stat.SendPk, r.Stat.RevcPk, r.Stat.LossPk, r.Stat.Jitter)
		if err != nil {
			seelog.Error("[func:PingStorageBatch] Exec ", r.Addr, " ", err)
			continue
		}
		if n, _ := res.RowsAffected(); n != 1 {
			continue
		}
		nOK, sumAvg := 0, 0.0
		var maxV, minV interface{}
		if r.Stat.LossPk < 100 {
			nOK, sumAvg, maxV = 1, r.Stat.AvgDelay, r.Stat.MaxDelay
			minV = math.Max(r.Stat.MinDelay, 0)
		}
		if _, err := roll.Exec(r.Addr, bucket, nOK, sumAvg, maxV, minV, r.Stat.LossPk, r.Stat.Jitter); err != nil {
			seelog.Error("[func:PingStorageBatch] rollup ", r.Addr, " ", err)
		}
	}
	roll.Close()
	stmt.Close()
	if err := tx.Commit(); err != nil {
		seelog.Error("[func:PingStorageBatch] Commit ", err)
		return false
	}
	seelog.Debug("[func:PingStorageBatch] (", logtime, ") stored ", len(batch), " targets in one tx")

	return true
}

// storeProbeTSDB 双写嵌入式时序库: 不持 SQLite 锁(刷盘压缩较慢), 失败不影响主链路与告警
func storeProbeTSDB(batch []targetResult, start time.Time) {
	if st := tsdb.Default(); st != nil {
		alignedTs := g.AlignUnixProbe(start.Unix())
		pts := make([]tsdb.Point, 0, len(batch))
		for _, r := range batch {
			pts = append(pts, tsdb.Point{
				Target: r.Addr,
				Sample: tsdb.Sample{
					Ts:       alignedTs,
					MaxDelay: r.Stat.MaxDelay,
					MinDelay: r.Stat.MinDelay,
					AvgDelay: r.Stat.AvgDelay,
					LossPk:   r.Stat.LossPk,
					Jitter:   r.Stat.Jitter,
				},
			})
		}
		if err := st.AppendBatch(pts); err != nil {
			seelog.Error("[func:PingStorageBatch] tsdb append ", err)
		}
	}
}
