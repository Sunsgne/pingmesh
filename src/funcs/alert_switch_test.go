package funcs

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zenlenet/pingmesh/src/g"
)

func TestAlertMasterSwitchSuppressesAndResumes(t *testing.T) {
	var hits int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hits, 1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	g.CfgLock.Lock()
	oldBase, oldAlert, oldCh := g.Cfg.Base, g.Cfg.Alert, g.Cfg.Channels
	g.Cfg.Base = map[string]int{"Alertenabled": -1}
	g.Cfg.Alert = map[string]string{}
	g.Cfg.Channels = []g.AlertChannel{
		{Type: "webhook", Name: "test-hook", Enabled: true, Params: map[string]string{"Url": srv.URL}},
	}
	g.CfgLock.Unlock()
	defer func() {
		g.CfgLock.Lock()
		g.Cfg.Base, g.Cfg.Alert, g.Cfg.Channels = oldBase, oldAlert, oldCh
		g.CfgLock.Unlock()
	}()

	if g.AlertEnabled() {
		t.Fatal("expected AlertEnabled() == false when Alertenabled == -1")
	}

	// 1) 总开关关闭: 即使通道 Enabled=true 也绝不外发
	NotifyBuilt(alertMsg{Kind: "alert", Title: "TEST", Link: "A->B", Plain: "body"})
	time.Sleep(150 * time.Millisecond)
	if got := atomic.LoadInt32(&hits); got != 0 {
		t.Fatalf("expected 0 webhook hits while master switch OFF, got %d", got)
	}

	// 2) 打开总开关: 立即恢复外发
	g.CfgLock.Lock()
	g.Cfg.Base["Alertenabled"] = 1
	g.CfgLock.Unlock()
	if !g.AlertEnabled() {
		t.Fatal("expected AlertEnabled() == true when Alertenabled == 1")
	}

	NotifyBuilt(alertMsg{Kind: "alert", Title: "TEST", Link: "A->B", Plain: "body"})
	deadline := time.Now().Add(2 * time.Second)
	for atomic.LoadInt32(&hits) == 0 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if got := atomic.LoadInt32(&hits); got != 1 {
		t.Fatalf("expected 1 webhook hit while master switch ON, got %d", got)
	}
}
