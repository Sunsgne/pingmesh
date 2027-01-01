package nettools

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// 外置高精度探测引擎(pmprobe, Rust)对接。
//
// 契约: 进程一次一轮, stdin 收 JSON 作业, stdout 回 JSON 结果; 任何异常(找不到二进制、
// 超时、非法输出、全丢)都返回 ok=false, 由调用方无缝回退到内置 Go 探测器。
// 这样即使引擎出问题也绝不会让整网探测中断。

type engineJob struct {
	Count     int      `json:"count"`
	SlotUs    int64    `json:"slot_us"`
	TimeoutMs int64    `json:"timeout_ms"`
	Size      int      `json:"size"`
	Targets   []string `json:"targets"`
}

type engineOut struct {
	Rtts [][]float64 `json:"rtts"`
}

var (
	engineOnce sync.Once
	engineBin  string // 发现到的 pmprobe 路径(""=不可用)
	engineMode string // "", "auto", "rust", "go"/"off"
)

func resolveEngine() {
	engineMode = strings.ToLower(strings.TrimSpace(os.Getenv("PINGMESH_PROBE_ENGINE")))
	if engineMode == "go" || engineMode == "off" || engineMode == "disable" {
		return
	}
	candidates := []string{}
	if p := strings.TrimSpace(os.Getenv("PMPROBE_BIN")); p != "" {
		candidates = append(candidates, p)
	}
	if exe, err := os.Executable(); err == nil {
		candidates = append(candidates, filepath.Join(filepath.Dir(exe), "pmprobe"))
	}
	candidates = append(candidates, "/app/pmprobe", "/opt/pingmesh/pmprobe")
	for _, c := range candidates {
		if fi, err := os.Stat(c); err == nil && !fi.IsDir() {
			engineBin = c
			return
		}
	}
}

// EngineAvailable 探测引擎当前是否可用(供日志/诊断)。
func EngineAvailable() (string, bool) {
	engineOnce.Do(resolveEngine)
	return engineBin, engineBin != ""
}

// RunPingEngine 用外置引擎跑一轮全互联探测, 返回与 RunPingBatchPaced 相同形状的 rtts。
// ok=false 表示引擎不可用或本轮失败, 调用方应回退到 Go 探测器。
func RunPingEngine(ips []*net.IPAddr, count int, slot, timeout time.Duration, size int) ([][]float64, bool) {
	engineOnce.Do(resolveEngine)
	if engineBin == "" || count <= 0 || len(ips) == 0 {
		return nil, false
	}

	targets := make([]string, len(ips))
	for i, ip := range ips {
		if ip != nil && ip.IP.To4() != nil {
			targets[i] = ip.IP.String()
		} else {
			targets[i] = "" // 引擎侧解析失败 → 该行保持 -1
		}
	}

	job := engineJob{
		Count:     count,
		SlotUs:    slot.Microseconds(),
		TimeoutMs: timeout.Milliseconds(),
		Size:      size,
		Targets:   targets,
	}
	payload, err := json.Marshal(job)
	if err != nil {
		return nil, false
	}

	// 整轮上界 ≈ 发包总时长(n*count*slot) + 末包超时, 再留足余量
	budget := time.Duration(len(ips)*count)*slot + timeout + 10*time.Second
	ctx, cancel := context.WithTimeout(context.Background(), budget)
	defer cancel()

	cmd := exec.CommandContext(ctx, engineBin)
	cmd.Stdin = strings.NewReader(string(payload))
	out, err := cmd.Output()
	if err != nil {
		return nil, false
	}
	var res engineOut
	if err := json.Unmarshal(out, &res); err != nil {
		return nil, false
	}
	if len(res.Rtts) != len(ips) {
		return nil, false
	}
	// 规整形状: 每行补齐到 count 长度(缺失计丢包)
	for i := range res.Rtts {
		if len(res.Rtts[i]) == count {
			continue
		}
		row := make([]float64, count)
		for j := range row {
			if j < len(res.Rtts[i]) {
				row[j] = res.Rtts[i][j]
			} else {
				row[j] = -1
			}
		}
		res.Rtts[i] = row
	}
	return res.Rtts, true
}
