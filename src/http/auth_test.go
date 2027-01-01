package http

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/zenlenet/pingmesh/src/g"
)

func testSign(secret, path, ts, nonce string) string {
	key := sha256.Sum256([]byte("zenlenet-pingmesh:" + secret))
	mac := hmac.New(sha256.New, key[:])
	mac.Write([]byte(path + "|" + ts + "|" + nonce))
	return hex.EncodeToString(mac.Sum(nil))
}

func TestDenyForClockSkewHeader(t *testing.T) {
	g.CfgLock.Lock()
	oldPwd := g.Cfg.Password
	g.Cfg.Password = "http-clock-skew-secret"
	g.CfgLock.Unlock()
	t.Cleanup(func() {
		g.CfgLock.Lock()
		g.Cfg.Password = oldPwd
		g.CfgLock.Unlock()
	})

	path := "/api/alerthealth.json"
	ts := strconv.FormatInt(time.Now().Unix()-7200, 10)
	nonce := "n123"

	// Authenticated peer with skewed clock gets diagnostic header
	sig := testSign("http-clock-skew-secret", path, ts, nonce)
	req := httptest.NewRequest(http.MethodGet, path+"?ts="+ts+"&nonce="+nonce+"&sign="+sig, nil)
	rec := httptest.NewRecorder()
	denyFor(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}
	if rec.Header().Get("X-PingMesh-Auth-Reason") != "clock_skew" {
		t.Fatalf("expected clock_skew header, got %q", rec.Header().Get("X-PingMesh-Auth-Reason"))
	}
	if rec.Header().Get("X-PingMesh-Clock-Skew") == "" {
		t.Fatal("expected X-PingMesh-Clock-Skew header")
	}

	// Unauthenticated caller with bad HMAC must NOT receive any diagnostic header
	badReq := httptest.NewRequest(http.MethodGet, path+"?ts="+ts+"&nonce="+nonce+"&sign=badbad", nil)
	badRec := httptest.NewRecorder()
	denyFor(badRec, badReq)
	if badRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", badRec.Code)
	}
	if badRec.Header().Get("X-PingMesh-Auth-Reason") != "" {
		t.Fatalf("unauthenticated caller leaked auth reason: %q", badRec.Header().Get("X-PingMesh-Auth-Reason"))
	}
}
