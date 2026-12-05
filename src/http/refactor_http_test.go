package http

import (
	"compress/gzip"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestGzipMiddleware(t *testing.T) {
	payload := strings.Repeat(`{"node":"HKG-EQHK1","delay":12.3,"loss":0}`, 40)
	h := gzipMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/notmod" {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=UTF-8")
		w.Write([]byte(payload))
	}))

	// 带 Accept-Encoding: gzip -> 返回 gzip 压缩且还原一致
	req := httptest.NewRequest(http.MethodGet, "/data", nil)
	req.Header.Set("Accept-Encoding", "gzip, deflate")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("expected gzip Content-Encoding, got %q", rec.Header().Get("Content-Encoding"))
	}
	if rec.Body.Len() >= len(payload)/2 {
		t.Fatalf("expected significant compression: raw=%d gz=%d", len(payload), rec.Body.Len())
	}
	gr, err := gzip.NewReader(rec.Body)
	if err != nil {
		t.Fatalf("gzip reader: %v", err)
	}
	defer gr.Close()
	raw, _ := io.ReadAll(gr)
	if string(raw) != payload {
		t.Fatalf("decompressed payload mismatch")
	}

	// 304 Not Modified 不应套 gzip 头
	req304 := httptest.NewRequest(http.MethodGet, "/notmod", nil)
	req304.Header.Set("Accept-Encoding", "gzip")
	rec304 := httptest.NewRecorder()
	h.ServeHTTP(rec304, req304)
	if rec304.Code != http.StatusNotModified || rec304.Header().Get("Content-Encoding") != "" {
		t.Fatalf("304 should not be gzipped: code=%d enc=%q", rec304.Code, rec304.Header().Get("Content-Encoding"))
	}
}

func TestBFFCacheSingleFlightAndTTL(t *testing.T) {
	cache := newBFFCache()
	var calls int32
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res := cache.getOrCompute("k1", 2*time.Second, false, func() []byte {
				atomic.AddInt32(&calls, 1)
				time.Sleep(40 * time.Millisecond)
				return []byte(`{"ok":true}`)
			})
			if string(res) != `{"ok":true}` {
				t.Errorf("unexpected payload %q", string(res))
			}
		}()
	}
	wg.Wait()
	if got := atomic.LoadInt32(&calls); got != 1 {
		t.Fatalf("expected single-flight to invoke compute once, got %d", got)
	}
	// TTL 内再次读取命中缓存
	_ = cache.getOrCompute("k1", 2*time.Second, false, func() []byte {
		atomic.AddInt32(&calls, 1)
		return []byte(`{"ok":false}`)
	})
	if got := atomic.LoadInt32(&calls); got != 1 {
		t.Fatalf("expected cached hit without recompute, got %d", got)
	}
	// bypass=true 强制刷新
	res := cache.getOrCompute("k1", 2*time.Second, true, func() []byte {
		atomic.AddInt32(&calls, 1)
		return []byte(`{"ok":"fresh"}`)
	})
	if string(res) != `{"ok":"fresh"}` || atomic.LoadInt32(&calls) != 2 {
		t.Fatalf("expected bypass refresh, got %q calls=%d", string(res), atomic.LoadInt32(&calls))
	}
}

func TestFetchPeerJSONAutoDecompressesGzip(t *testing.T) {
	srv := httptest.NewServer(gzipMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=UTF-8")
		w.Write([]byte(`{"from":"10.100.1.3","status":"ok"}`))
	})))
	defer srv.Close()

	var out map[string]string
	if err := fetchPeerJSON(context.Background(), srv.URL+"/api/pingmesh.json", 3*time.Second, &out); err != nil {
		t.Fatalf("fetchPeerJSON failed on gzipped peer response: %v", err)
	}
	if out["from"] != "10.100.1.3" || out["status"] != "ok" {
		t.Fatalf("unexpected decoded map: %+v", out)
	}
}
