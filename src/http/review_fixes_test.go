package http

import (
	"bytes"
	"context"
	"database/sql"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/zenlenet/pingmesh/src/g"
)

func TestCSRFGuardCoversAlertWrites(t *testing.T) {
	h := csrfGuard(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) }))
	do := func(method, target, body, site string) int {
		req := httptest.NewRequest(method, target, strings.NewReader(body))
		if body != "" {
			req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		}
		req.Header.Set("Sec-Fetch-Site", site)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	for _, c := range []struct {
		name, method, target, body, site string
		want                             int
	}{
		{"ack by link", "GET", "/api/alertevent/ack.json?id=1&reason=x", "", "cross-site", 405},
		{"ack cross-site post", "POST", "/api/alertevent/ack.json", "id=1", "cross-site", 403},
		{"ack from page", "POST", "/api/alertevent/ack.json", "id=1", "same-origin", 200},
		{"mute by link", "GET", "/api/globalmute.json?action=add&target=a", "", "cross-site", 405},
		{"mute action in body", "POST", "/api/globalmute.json", "action=add&target=a", "cross-site", 403},
		{"mute from page", "POST", "/api/globalmute.json", "action=add&target=a", "same-origin", 200},
		{"mute list", "GET", "/api/globalmute.json?action=list", "", "same-origin", 200},
	} {
		if got := do(c.method, c.target, c.body, c.site); got != c.want {
			t.Errorf("%s: got %d, want %d", c.name, got, c.want)
		}
	}
}

func TestElectionRPCBodySignature(t *testing.T) {
	g.CfgLock.Lock()
	oldPwd, oldMode := g.Cfg.Password, g.Cfg.Mode
	g.Cfg.Password, g.Cfg.Mode = "rpc-test", map[string]string{"Epoch": "1"}
	g.CfgLock.Unlock()
	defer func() {
		g.CfgLock.Lock()
		g.Cfg.Password, g.Cfg.Mode = oldPwd, oldMode
		g.CfgLock.Unlock()
		electionBodySigned.Store(false)
	}()
	const u = "http://10.0.0.1:8899/api/cluster/heartbeat.json"
	body := []byte(`{"term":1,"leader":"10.0.0.1:8899","lease_ms":15000}`)
	call := func(url string, b []byte) (bool, bool) {
		var hb g.HeartbeatRequest
		return readElectionRPC(httptest.NewRecorder(), httptest.NewRequest("POST", url, bytes.NewReader(b)), &hb)
	}
	signed, _ := g.SignURLWithBody(u, "rpc-test", body)
	if s, ok := call(signed, body); !s || !ok {
		t.Fatal("valid signed body rejected")
	}
	signed, _ = g.SignURLWithBody(u, "rpc-test", body)
	if _, ok := call(signed, bytes.Replace(body, []byte(`"term":1`), []byte(`"term":9`), 1)); ok {
		t.Fatal("tampered body accepted")
	}
	if s, ok := call(g.SignURL(u, "rpc-test"), body); s || !ok {
		t.Fatal("unsigned body must be accepted before the cluster has switched over")
	}
	electionBodySigned.Store(true)
	if _, ok := call(g.SignURL(u, "rpc-test"), body); ok {
		t.Fatal("unsigned body accepted after the switch-over")
	}
}

func TestLocalAlertRowsReadsOwnNode(t *testing.T) {
	db, err := sql.Open("sqlite", "file:localalerts?mode=memory&cache=shared")
	if err != nil {
		t.Fatal(err)
	}
	oldDb := g.Db
	g.Db = db
	defer func() { db.Close(); g.Db = oldDb }()
	g.InitDbSchema()
	if _, err := db.Exec(`INSERT INTO alertlog(logtime, targetip, targetname, tracert, alerttype, tag, loss) VALUES('2027-01-01 10:00','10.9.9.9','T','[]','loss','LOSS:x',12)`); err != nil {
		t.Fatal(err)
	}
	rows := localAlertRows(context.Background(), "2027-01-01 00:00:00", "2027-01-01 23:59:59", 10)
	if len(rows) != 1 || rows[0].Id == 0 || rows[0].Loss != 12 || rows[0].Occur != 1 {
		t.Fatalf("unexpected rows: %+v", rows)
	}
}

func TestPeerClientDoesNotFollowRedirects(t *testing.T) {
	hit := false
	inner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hit = true; w.Write([]byte(`{"secret":"x"}`)) }))
	defer inner.Close()
	peer := httptest.NewServer(http.RedirectHandler(inner.URL, http.StatusFound))
	defer peer.Close()
	var out map[string]string
	if err := fetchPeerJSON(context.Background(), peer.URL+"/api/topology.json", 2e9, &out); err == nil || hit {
		t.Fatalf("redirect followed: err=%v hit=%v out=%v", err, hit, out)
	}
}
