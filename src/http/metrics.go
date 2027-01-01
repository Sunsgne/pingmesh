package http

import (
	"net/http"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/zenlenet/pingmesh/src/funcs"
	"github.com/zenlenet/pingmesh/src/g"
	"github.com/zenlenet/pingmesh/src/tsdb"
)

var processStart = time.Now()

// configMetricsRoutes 注册 Prometheus 文本格式的 /metrics 自观测端点。
// 内网 Prometheus 直连节点端口抓取, 无需会话; 经 nginx 来的公网请求需登录(内容含节点名和内网 IP)。
func configMetricsRoutes() {
	http.HandleFunc("/metrics", metricsHandler)
}

func metricsHandler(w http.ResponseWriter, r *http.Request) {
	if !opsVisible(r) {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	var b strings.Builder
	writeMetrics(&b)
	_, _ = w.Write([]byte(b.String()))
}

func lbl(v string) string {
	r := strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`)
	return r.Replace(v)
}

func mHelp(b *strings.Builder, name, help, typ string) {
	b.WriteString("# HELP " + name + " " + help + "\n")
	b.WriteString("# TYPE " + name + " " + typ + "\n")
}

func mGauge(b *strings.Builder, name string, val float64) {
	b.WriteString(name + " " + strconv.FormatFloat(val, 'f', -1, 64) + "\n")
}

func bool01(v bool) float64 {
	if v {
		return 1
	}
	return 0
}

func writeMetrics(b *strings.Builder) {
	g.CfgLock.RLock()
	ver := g.Cfg.Ver
	node := g.Cfg.Name
	addr := g.Cfg.Addr
	g.CfgLock.RUnlock()

	mHelp(b, "pingmesh_build_info", "构建与节点标识", "gauge")
	b.WriteString(`pingmesh_build_info{version="` + lbl(ver) + `",commit="` + lbl(g.BuildCommit) +
		`",node="` + lbl(node) + `",addr="` + lbl(addr) + `"} 1` + "\n")

	mHelp(b, "pingmesh_up", "节点存活(恒为1, 用于抓取存活判定)", "gauge")
	mGauge(b, "pingmesh_up", 1)

	mHelp(b, "pingmesh_epoch", "配置纪元(集群收敛判定)", "gauge")
	mGauge(b, "pingmesh_epoch", float64(g.GetEpoch()))

	mHelp(b, "pingmesh_acting_master", "本节点是否为当前代理主节点", "gauge")
	mGauge(b, "pingmesh_acting_master", bool01(g.IsActingMaster()))

	es := g.GetElectionSnapshot()
	mHelp(b, "pingmesh_election_term", "法定多数选主当前任期号", "gauge")
	mGauge(b, "pingmesh_election_term", float64(es.Term))
	mHelp(b, "pingmesh_election_quorum_size", "法定多数所需票数", "gauge")
	mGauge(b, "pingmesh_election_quorum_size", float64(es.QuorumSize))
	mHelp(b, "pingmesh_election_quorum_acks", "最近一次选主/租约心跳确认数", "gauge")
	mGauge(b, "pingmesh_election_quorum_acks", float64(es.LastAcks))
	mHelp(b, "pingmesh_election_quorum_mode", "法定多数选主模式是否生效(1=quorum, 0=legacy/standalone)", "gauge")
	mGauge(b, "pingmesh_election_quorum_mode", bool01(es.Mode == "quorum"))

	// 集群成员
	net := g.SnapshotNetwork()
	total, mesh := 0, 0
	for _, m := range net {
		total++
		if m.Pingmesh {
			mesh++
		}
	}
	mHelp(b, "pingmesh_cluster_members", "集群成员数", "gauge")
	mGauge(b, "pingmesh_cluster_members", float64(total))
	mHelp(b, "pingmesh_cluster_members_pingmesh", "具备探测能力的成员数", "gauge")
	mGauge(b, "pingmesh_cluster_members_pingmesh", float64(mesh))

	// 探测自观测快照
	snap := g.GetProbeSnapshot()
	mHelp(b, "pingmesh_probe_engine_active", "最近一轮是否使用外置高精度引擎(pmprobe)", "gauge")
	mGauge(b, "pingmesh_probe_engine_active", bool01(snap.EngineActive))
	mHelp(b, "pingmesh_probe_targets", "最近一轮探测目标数", "gauge")
	mGauge(b, "pingmesh_probe_targets", float64(snap.Targets))
	mHelp(b, "pingmesh_probe_cycle_seconds", "最近一轮探测耗时(秒)", "gauge")
	mGauge(b, "pingmesh_probe_cycle_seconds", snap.CycleSeconds)
	mHelp(b, "pingmesh_probe_snapshot_age_seconds", "最近一轮探测距今(秒); 尚未完成过探测时不输出样本", "gauge")
	if !snap.At.IsZero() {
		mGauge(b, "pingmesh_probe_snapshot_age_seconds", time.Since(snap.At).Seconds())
	}

	// 每目标指标: 严格按 Prometheus 文本规范将同一指标族的 HELP/TYPE 与样本连续输出(避免交错导致严格抓取器拒收)
	names := map[string]string{}
	for _, m := range net {
		names[m.Addr] = m.Name
	}
	targetTags := make([]string, len(snap.Results))
	for i, res := range snap.Results {
		targetTags[i] = `{target="` + lbl(res.Target) + `",name="` + lbl(names[res.Target]) + `"}`
	}
	// 全丢时没有时延可言: 不输出样本, 否则 0 会被当成极低时延
	emitDelay := func(name, help string, get func(g.ProbeResult) float64) {
		mHelp(b, name, help, "gauge")
		for i, res := range snap.Results {
			if res.St.RevcPk > 0 {
				b.WriteString(name + targetTags[i] + " " + strconv.FormatFloat(get(res), 'f', -1, 64) + "\n")
			}
		}
	}
	emitTargetFloat := func(name, help string, get func(g.ProbeResult) float64) {
		mHelp(b, name, help, "gauge")
		for i, res := range snap.Results {
			b.WriteString(name + targetTags[i] + " " + strconv.FormatFloat(get(res), 'f', -1, 64) + "\n")
		}
	}
	emitTargetInt := func(name, help string, get func(g.ProbeResult) int) {
		mHelp(b, name, help, "gauge")
		for i, res := range snap.Results {
			b.WriteString(name + targetTags[i] + " " + strconv.Itoa(get(res)) + "\n")
		}
	}
	emitDelay("pingmesh_probe_delay_ms", "每目标平均时延(ms)", func(r g.ProbeResult) float64 { return r.St.AvgDelay })
	emitDelay("pingmesh_probe_min_delay_ms", "每目标最小时延(ms)", func(r g.ProbeResult) float64 {
		if r.St.MinDelay < 0 {
			return 0
		}
		return r.St.MinDelay
	})
	emitDelay("pingmesh_probe_max_delay_ms", "每目标最大时延(ms)", func(r g.ProbeResult) float64 { return r.St.MaxDelay })
	emitDelay("pingmesh_probe_jitter_ms", "每目标抖动(ms)", func(r g.ProbeResult) float64 { return r.St.Jitter })
	emitTargetFloat("pingmesh_probe_loss_ratio", "每目标丢包率(0..1)", func(r g.ProbeResult) float64 { return r.St.LossPk / 100.0 })
	emitTargetInt("pingmesh_probe_sent_packets", "每目标本轮发包数", func(r g.ProbeResult) int { return r.St.SendPk })
	emitTargetInt("pingmesh_probe_recv_packets", "每目标本轮收包数", func(r g.ProbeResult) int { return r.St.RevcPk })

	// 告警
	mHelp(b, "pingmesh_alert_enabled", "全局告警通知总开关状态(1=开启, 0=暂停)", "gauge")
	mGauge(b, "pingmesh_alert_enabled", bool01(g.AlertEnabled()))
	mHelp(b, "pingmesh_alert_open_events", "当前未恢复告警事件数", "gauge")
	mGauge(b, "pingmesh_alert_open_events", float64(funcs.OpenEventCount()))

	// 嵌入式时序库(TSDB)
	st := tsdb.Default()
	mHelp(b, "pingmesh_tsdb_enabled", "嵌入式时序库是否已启用", "gauge")
	mGauge(b, "pingmesh_tsdb_enabled", bool01(st != nil))
	if st != nil {
		ts := st.Stats()
		mHelp(b, "pingmesh_tsdb_writes_total", "TSDB 累计写入样本数", "counter")
		mGauge(b, "pingmesh_tsdb_writes_total", float64(ts.Writes))
		mHelp(b, "pingmesh_tsdb_write_errors_total", "TSDB 写入错误次数", "counter")
		mGauge(b, "pingmesh_tsdb_write_errors_total", float64(ts.WriteErrors))
		mHelp(b, "pingmesh_tsdb_reads_total", "TSDB 累计查询次数", "counter")
		mGauge(b, "pingmesh_tsdb_reads_total", float64(ts.Reads))
		mHelp(b, "pingmesh_tsdb_fast_skips_total", "TSDB 长周期零解压快路径命中次数", "counter")
		mGauge(b, "pingmesh_tsdb_fast_skips_total", float64(ts.FastSkips))
		mHelp(b, "pingmesh_tsdb_blocks", "TSDB 磁盘分区块文件数", "gauge")
		mGauge(b, "pingmesh_tsdb_blocks", float64(ts.Blocks))
		mHelp(b, "pingmesh_tsdb_bytes", "TSDB 磁盘占用字节", "gauge")
		mGauge(b, "pingmesh_tsdb_bytes", float64(ts.Bytes))
		mHelp(b, "pingmesh_tsdb_head_samples", "TSDB 内存 Head 缓冲样本数", "gauge")
		mGauge(b, "pingmesh_tsdb_head_samples", float64(ts.HeadSamples))
	}

	// Go 运行时
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	mHelp(b, "pingmesh_goroutines", "当前 goroutine 数", "gauge")
	mGauge(b, "pingmesh_goroutines", float64(runtime.NumGoroutine()))
	mHelp(b, "pingmesh_memory_alloc_bytes", "当前堆分配字节", "gauge")
	mGauge(b, "pingmesh_memory_alloc_bytes", float64(ms.Alloc))
	mHelp(b, "pingmesh_memory_sys_bytes", "向系统申请的内存字节", "gauge")
	mGauge(b, "pingmesh_memory_sys_bytes", float64(ms.Sys))
	mHelp(b, "pingmesh_gc_total", "GC 次数累计", "counter")
	mGauge(b, "pingmesh_gc_total", float64(ms.NumGC))
	mHelp(b, "pingmesh_process_start_time_seconds", "进程启动时刻(Unix 秒)", "gauge")
	mGauge(b, "pingmesh_process_start_time_seconds", float64(processStart.Unix()))
}
