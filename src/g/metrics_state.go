package g

import (
	"sync"
	"time"
)

// 探测自观测快照: 每轮探测结束后由 funcs.Ping 写入, /metrics 读取。
// 只保留最近一轮的聚合结果, 不保留历史(历史在时序库/pinglog)。

type ProbeResult struct {
	Target string
	St     PingSt
}

type ProbeSnapshot struct {
	At           time.Time
	CycleSeconds float64
	Targets      int
	EngineActive bool
	Results      []ProbeResult
}

var (
	probeSnapMu sync.RWMutex
	probeSnap   ProbeSnapshot
)

// SetProbeSnapshot 原子替换最近一轮探测快照。
func SetProbeSnapshot(s ProbeSnapshot) {
	probeSnapMu.Lock()
	probeSnap = s
	probeSnapMu.Unlock()
}

// GetProbeSnapshot 读取最近一轮探测快照(返回副本, 调用方可安全遍历)。
func GetProbeSnapshot() ProbeSnapshot {
	probeSnapMu.RLock()
	defer probeSnapMu.RUnlock()
	cp := probeSnap
	cp.Results = append([]ProbeResult(nil), probeSnap.Results...)
	return cp
}
