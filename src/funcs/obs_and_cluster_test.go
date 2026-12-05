package funcs

import (
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zenlenet/pingmesh/src/g"
)

func TestLossPercentAndFinalizePingStat(t *testing.T) {
	if got := lossPercent(0, 0); got != 100 {
		t.Fatalf("sent=0 loss = %v, want 100", got)
	}
	if got := lossPercent(1, 200); got != 0.5 {
		t.Fatalf("1/200 loss = %v, want 0.5", got)
	}

	// 全丢失
	st := finalizePingStat([]float64{-1, -1, -1})
	if st.SendPk != 3 || st.RevcPk != 0 || st.LossPk != 100 || st.AvgDelay != 0 || st.MinDelay != -1 {
		t.Fatalf("all-lost stat unexpected: %+v", st)
	}

	// 正常 + 部分丢包 + 抖动
	st = finalizePingStat([]float64{10, 14, -1, 12})
	if st.SendPk != 4 || st.RevcPk != 3 || st.LossPk != 25 {
		t.Fatalf("counts unexpected: %+v", st)
	}
	if st.MinDelay != 10 || st.MaxDelay != 14 || math.Abs(st.AvgDelay-12) > 1e-6 {
		t.Fatalf("delays unexpected: %+v", st)
	}
	// 相邻有效回包差: |14-10|=4, |12-14|=2 => jitter = 3
	if math.Abs(st.Jitter-3) > 1e-6 {
		t.Fatalf("jitter = %v, want 3", st.Jitter)
	}
}

func TestPublishProbeSnapshotAndOpenEventCount(t *testing.T) {
	batch := []targetResult{
		{Addr: "10.0.0.2", Stat: g.PingSt{AvgDelay: 5.5, SendPk: 10, RevcPk: 10}},
	}
	publishProbeSnapshot(batch, 1500*time.Millisecond, true)
	snap := g.GetProbeSnapshot()
	if snap.Targets != 1 || len(snap.Results) != 1 || snap.Results[0].Target != "10.0.0.2" || !snap.EngineActive {
		t.Fatalf("snapshot mismatch: %+v", snap)
	}
	// 回退到 Go 探测器时 EngineActive 必须准确反映为 false
	publishProbeSnapshot(batch, 1500*time.Millisecond, false)
	if g.GetProbeSnapshot().EngineActive {
		t.Fatal("EngineActive should be false when cycle fell back to Go")
	}
	if math.Abs(snap.CycleSeconds-1.5) > 1e-6 {
		t.Fatalf("CycleSeconds = %v, want 1.5", snap.CycleSeconds)
	}

	// OpenEventCount 与 openEvents 同步
	eventMu.Lock()
	old := openEvents
	openEvents = map[string]*alertEvent{"E1": {ID: "E1"}, "E2": {ID: "E2"}}
	eventMu.Unlock()
	defer func() {
		eventMu.Lock()
		openEvents = old
		eventMu.Unlock()
	}()
	if got := OpenEventCount(); got != 2 {
		t.Fatalf("OpenEventCount = %d, want 2", got)
	}
}

func TestProbeClusterInfoVariants(t *testing.T) {
	// 1) 正常 JSON 节点
	srvOK := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(clusterPeerInfo{
			Addr: "10.0.0.2", Name: "N2", Epoch: 42, Acting: true, UserRev: 3, AlertRev: 5,
		})
	}))
	defer srvOK.Close()
	epOK := strings.TrimPrefix(srvOK.URL, "http://")
	info, ok := probeClusterInfo(epOK, 2*time.Second)
	if !ok || info.Legacy || info.Epoch != 42 || !info.Acting || info.Name != "N2" {
		t.Fatalf("probe OK failed: ok=%v info=%+v", ok, info)
	}

	// 2) 旧版 404 节点应标记 Legacy=true 且 ok=true(可达)
	srvLegacy := httptest.NewServer(http.NotFoundHandler())
	defer srvLegacy.Close()
	epLegacy := strings.TrimPrefix(srvLegacy.URL, "http://")
	info, ok = probeClusterInfo(epLegacy, 2*time.Second)
	if !ok || !info.Legacy {
		t.Fatalf("probe 404 expected ok=true Legacy=true, got ok=%v Legacy=%v", ok, info.Legacy)
	}

	// 3) 非法 JSON 也应标记 Legacy=true
	srvBad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("{broken"))
	}))
	defer srvBad.Close()
	epBad := strings.TrimPrefix(srvBad.URL, "http://")
	info, ok = probeClusterInfo(epBad, 2*time.Second)
	if !ok || !info.Legacy {
		t.Fatalf("probe bad json expected ok=true Legacy=true, got ok=%v Legacy=%v", ok, info.Legacy)
	}

	// 4) 不可达节点返回 ok=false
	_, ok = probeClusterInfo("127.0.0.1:1", 200*time.Millisecond)
	if ok {
		t.Fatal("unreachable endpoint should return ok=false")
	}
}

func TestCloudEndpointHostPortAndDisplayName(t *testing.T) {
	if got := cloudEndpointHostPort("http://10.0.0.1:8899/api/config.json"); got != "10.0.0.1:8899" {
		t.Fatalf("got %q", got)
	}
	if got := cloudEndpointHostPort("10.0.0.2:8899/foo"); got != "10.0.0.2:8899" {
		t.Fatalf("got %q", got)
	}
	if got := cloudEndpointHostPort("  "); got != "" {
		t.Fatalf("got %q", got)
	}
	if got := nodeDisplayName("正式名", "简称"); got != "正式名" {
		t.Fatalf("got %q", got)
	}
	if got := nodeDisplayName("  ", "简称"); got != "简称" {
		t.Fatalf("got %q", got)
	}
}

func TestBroadcastSyncNow(t *testing.T) {
	var hits int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/cluster/sync-now.json" {
			atomic.AddInt32(&hits, 1)
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()
	peer := strings.TrimPrefix(srv.URL, "http://")

	g.CfgLock.Lock()
	oldAddr, oldPort, oldMode, oldNet := g.Cfg.Addr, g.Cfg.Port, g.Cfg.Mode, g.Cfg.Network
	g.Cfg.Addr = "10.99.99.99"
	g.Cfg.Port = 8899
	g.Cfg.Mode = map[string]string{"Master": peer}
	g.Cfg.Network = map[string]g.NetworkMember{}
	g.CfgLock.Unlock()
	defer func() {
		g.CfgLock.Lock()
		g.Cfg.Addr, g.Cfg.Port, g.Cfg.Mode, g.Cfg.Network = oldAddr, oldPort, oldMode, oldNet
		g.CfgLock.Unlock()
	}()

	okCnt, total := BroadcastSyncNow()
	if total != 1 || okCnt != 1 || atomic.LoadInt32(&hits) != 1 {
		t.Fatalf("BroadcastSyncNow got ok=%d total=%d hits=%d", okCnt, total, hits)
	}
}
