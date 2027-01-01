package http

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/zenlenet/pingmesh/src/g"
)

func TestLabelEscape(t *testing.T) {
	got := lbl(`node"a\b` + "\nc")
	want := `node\"a\\b\nc`
	if got != want {
		t.Fatalf("lbl() = %q, want %q", got, want)
	}
}

func TestWriteMetricsFormatAndContent(t *testing.T) {
	g.CfgLock.Lock()
	oldVer, oldName, oldAddr, oldNet := g.Cfg.Ver, g.Cfg.Name, g.Cfg.Addr, g.Cfg.Network
	g.Cfg.Ver = "2.0.0-test"
	g.Cfg.Name = `SIN-"01"`
	g.Cfg.Addr = "10.100.1.8"
	g.Cfg.Network = map[string]g.NetworkMember{
		"10.100.1.8": {Name: "SIN", Addr: "10.100.1.8", Pingmesh: true},
		"10.100.1.9": {Name: "TYO", Addr: "10.100.1.9", Pingmesh: true},
		"10.100.1.5": {Name: "EXT", Addr: "10.100.1.5", Pingmesh: false},
	}
	g.CfgLock.Unlock()
	defer func() {
		g.CfgLock.Lock()
		g.Cfg.Ver, g.Cfg.Name, g.Cfg.Addr, g.Cfg.Network = oldVer, oldName, oldAddr, oldNet
		g.CfgLock.Unlock()
	}()

	g.SetActingMaster(true)
	defer g.SetActingMaster(false)

	g.SetProbeSnapshot(g.ProbeSnapshot{
		At:           time.Now().Add(-2 * time.Second),
		CycleSeconds: 9.75,
		Targets:      1,
		EngineActive: true,
		Results: []g.ProbeResult{
			{
				Target: "10.100.1.9",
				St: g.PingSt{
					AvgDelay: 68.5, MinDelay: 67.1, MaxDelay: 70.2,
					Jitter: 0.4, LossPk: 2.5, SendPk: 120, RevcPk: 117,
				},
			},
			{
				Target: "10.100.1.5",
				St: g.PingSt{
					AvgDelay: 0, MinDelay: -1, MaxDelay: 0,
					Jitter: 0, LossPk: 100, SendPk: 120, RevcPk: 0,
				},
			},
		},
	})

	var b strings.Builder
	writeMetrics(&b)
	out := b.String()

	required := []string{
		`pingmesh_build_info{version="2.0.0-test",`,
		`node="SIN-\"01\""`,
		"pingmesh_up 1",
		"pingmesh_acting_master 1",
		"pingmesh_cluster_members 3",
		"pingmesh_cluster_members_pingmesh 2",
		"pingmesh_probe_engine_active 1",
		"pingmesh_probe_targets 1",
		`pingmesh_probe_delay_ms{target="10.100.1.9",name="TYO"} 68.5`,
		`pingmesh_probe_loss_ratio{target="10.100.1.5",name="EXT"} 1`,
		`pingmesh_probe_loss_ratio{target="10.100.1.9",name="TYO"} 0.025`,
		`pingmesh_probe_sent_packets{target="10.100.1.9",name="TYO"} 120`,
		`pingmesh_probe_recv_packets{target="10.100.1.9",name="TYO"} 117`,
		"pingmesh_alert_open_events ",
		"pingmesh_goroutines ",
	}
	for _, want := range required {
		if !strings.Contains(out, want) {
			t.Errorf("metrics output missing %q", want)
		}
	}

	if strings.Contains(out, `delay_ms{target="10.100.1.5"`) {
		t.Error("a target with 100% loss must not report a latency sample")
	}

	// 验证 Prometheus 文本规范: 所有样本行格式合法, 且同一指标族必须连续输出(不可交错)
	seenClosed := map[string]bool{}
	curFamily := ""
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		if strings.HasPrefix(line, "#") || line == "" {
			continue
		}
		idx := strings.LastIndex(line, " ")
		if idx <= 0 || idx == len(line)-1 {
			t.Errorf("malformed metric line: %q", line)
			continue
		}
		metricName := line[:idx]
		if bi := strings.IndexByte(metricName, '{'); bi >= 0 {
			metricName = metricName[:bi]
		}
		if metricName != curFamily {
			if seenClosed[metricName] {
				t.Errorf("non-contiguous interleaved metric family %q (violates Prometheus exposition format)", metricName)
			}
			if curFamily != "" {
				seenClosed[curFamily] = true
			}
			curFamily = metricName
		}
	}
}

func TestMetricsVisibility(t *testing.T) {
	get := func(proxied bool) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
		if proxied {
			req.RemoteAddr = "127.0.0.1:5000"
			req.Header.Set("X-Real-IP", "203.0.113.9")
			req.Header.Set("X-Forwarded-For", "203.0.113.9")
		}
		rec := httptest.NewRecorder()
		metricsHandler(rec, req)
		return rec
	}
	rec := get(false)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Content-Type"), "text/plain") || !strings.Contains(rec.Body.String(), "pingmesh_up 1") {
		t.Fatalf("direct scrape failed: %d %q", rec.Code, rec.Header().Get("Content-Type"))
	}
	if rec := get(true); rec.Code != http.StatusNotFound || strings.Contains(rec.Body.String(), "pingmesh") {
		t.Fatalf("anonymous request through the public proxy must not see metrics: %d", rec.Code)
	}
}
