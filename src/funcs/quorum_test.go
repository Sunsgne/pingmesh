package funcs

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/zenlenet/pingmesh/src/g"
)

func setupQuorumTestConfig(t *testing.T, selfAddr string, peers []string) func() {
	t.Helper()
	g.CfgLock.Lock()
	oldAddr, oldPort, oldMode, oldNet, oldPwd := g.Cfg.Addr, g.Cfg.Port, g.Cfg.Mode, g.Cfg.Network, g.Cfg.Password
	g.Cfg.Addr = selfAddr
	g.Cfg.Port = 8899
	g.Cfg.Password = "test-cluster-token"
	g.Cfg.Mode = map[string]string{
		"Type":       "local",
		"Master":     selfAddr + ":8899",
		"Standbys":   strings.Join(peers, ","),
		"MasterAuto": "false",
		"Epoch":      "10",
	}
	g.Cfg.Network = map[string]g.NetworkMember{}
	g.CfgLock.Unlock()
	g.ResetElectionStateForTest()
	quorumLeaseMiss = 0

	return func() {
		g.ResetElectionStateForTest()
		quorumLeaseMiss = 0
		g.CfgLock.Lock()
		g.Cfg.Addr, g.Cfg.Port, g.Cfg.Mode, g.Cfg.Network, g.Cfg.Password = oldAddr, oldPort, oldMode, oldNet, oldPwd
		g.CfgLock.Unlock()
	}
}

func TestQuorumElectionAndPartitionStepDown(t *testing.T) {
	var partitioned int32
	mkPeer := func() *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if atomic.LoadInt32(&partitioned) == 1 {
				// 模拟分区拒绝/不可达(非 404)
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			switch r.URL.Path {
			case "/api/cluster/vote.json":
				var req g.VoteRequest
				_ = json.NewDecoder(r.Body).Decode(&req)
				_ = json.NewEncoder(w).Encode(g.VoteResponse{Term: req.Term, Granted: true})
			case "/api/cluster/heartbeat.json":
				var req g.HeartbeatRequest
				_ = json.NewDecoder(r.Body).Decode(&req)
				_ = json.NewEncoder(w).Encode(g.HeartbeatResponse{Term: req.Term, OK: true})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
	}
	p1, p2 := mkPeer(), mkPeer()
	defer p1.Close()
	defer p2.Close()

	peers := []string{strings.TrimPrefix(p1.URL, "http://"), strings.TrimPrefix(p2.URL, "http://")}
	cleanup := setupQuorumTestConfig(t, "10.99.0.1", peers)
	defer cleanup()

	// 1) 正常全联通(3 节点, quorum=2): 首次 QuorumTick 即赢得 3/3 票当选
	QuorumTick()
	if !g.IsActingMaster() {
		t.Fatal("expected to win quorum election with 3/3 votes")
	}
	st := g.GetElectionSnapshot()
	if st.Term != 1 || st.QuorumSize != 2 || st.LastAcks != 3 || st.Mode != "quorum" {
		t.Fatalf("unexpected election snapshot: %+v", st)
	}

	// 2) 触发网络分区(本节点仅见自己 1/3 < quorum=2): 连续失去法定多数必须主动退位!
	atomic.StoreInt32(&partitioned, 1)
	QuorumTick()
	QuorumTick()
	if g.IsActingMaster() {
		t.Fatal("partitioned minority leader MUST step down when quorum is lost!")
	}

	// 3) 分区期间多次尝试选主: 仅得 1/3 票, 严禁重新当选且 Pre-Vote 不得抬高 Term(防恢复后打断健康主)
	termBefore := g.GetElectionSnapshot().Term
	for i := 0; i < 5; i++ {
		QuorumTick()
		if g.IsActingMaster() {
			t.Fatal("minority node MUST NOT elect itself during partition!")
		}
	}
	if after := g.GetElectionSnapshot().Term; after != termBefore {
		t.Fatalf("Pre-Vote failed to prevent term inflation during partition: term %d -> %d", termBefore, after)
	}

	// 4) 分区恢复: Pre-Vote 通过后正式递增 Term 并当选
	atomic.StoreInt32(&partitioned, 0)
	QuorumTick()
	if !g.IsActingMaster() {
		t.Fatal("expected to re-elect after partition heals")
	}
	if g.GetElectionSnapshot().Term != termBefore+1 {
		t.Fatalf("expected term=%d after clean re-election, got %d", termBefore+1, g.GetElectionSnapshot().Term)
	}
}

func TestQuorumRollingUpgradeLegacy404Compat(t *testing.T) {
	// 模拟滚动升级过渡期: 两个对端节点均在线但运行旧版本(返回 404)
	legacyPeer := func() *httptest.Server {
		return httptest.NewServer(http.NotFoundHandler())
	}
	p1, p2 := legacyPeer(), legacyPeer()
	defer p1.Close()
	defer p2.Close()

	peers := []string{strings.TrimPrefix(p1.URL, "http://"), strings.TrimPrefix(p2.URL, "http://")}
	cleanup := setupQuorumTestConfig(t, "10.99.0.1", peers)
	defer cleanup()

	// 主节点(prio=0)应借助可达 404 节点维持平滑升级过渡而不丢失领导权
	QuorumTick()
	if !g.IsActingMaster() {
		t.Fatal("rolling upgrade with reachable legacy 404 peers should keep primary leader active")
	}
	if st := g.GetElectionSnapshot(); st.Mode != "legacy" {
		t.Fatalf("expected mode=legacy during rolling upgrade, got %+v", st)
	}
}
