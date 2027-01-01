package nettools

import (
	"net"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func resetEngineState() {
	engineOnce = sync.Once{}
	engineBin = ""
	engineMode = ""
}

func makeFakeProbe(t *testing.T, script string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "pmprobe")
	if err := os.WriteFile(p, []byte("#!/bin/sh\n"+script+"\n"), 0755); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestEngineDisabledByEnv(t *testing.T) {
	for _, mode := range []string{"go", "off", "disable", " GO "} {
		t.Run(mode, func(t *testing.T) {
			resetEngineState()
			t.Setenv("PINGMESH_PROBE_ENGINE", mode)
			t.Setenv("PMPROBE_BIN", makeFakeProbe(t, `echo '{"rtts":[[1.0]]}'`))
			if bin, ok := EngineAvailable(); ok || bin != "" {
				t.Fatalf("mode %q expected engine disabled, got bin=%q ok=%v", mode, bin, ok)
			}
			ips := []*net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}
			if rtts, ok := RunPingEngine(ips, 1, time.Millisecond, time.Second, 56); ok || rtts != nil {
				t.Fatalf("expected fallback when disabled, got ok=%v rtts=%v", ok, rtts)
			}
		})
	}
}

func TestRunPingEngineSuccessAndRowPadding(t *testing.T) {
	resetEngineState()
	t.Setenv("PINGMESH_PROBE_ENGINE", "")
	// 第 1 行完整 3 个值, 第 2 行仅 1 个值(应自动补 -1 到 count=3)
	fake := makeFakeProbe(t, `cat >/dev/null; echo '{"rtts":[[0.12,0.15,-1],[1.5]]}'`)
	t.Setenv("PMPROBE_BIN", fake)

	bin, ok := EngineAvailable()
	if !ok || bin != fake {
		t.Fatalf("expected fake engine %q, got %q ok=%v", fake, bin, ok)
	}

	ips := []*net.IPAddr{
		{IP: net.ParseIP("127.0.0.1")},
		nil, // nil IP 应作为 "" 传给引擎而不 panic
	}
	rtts, ok := RunPingEngine(ips, 3, time.Millisecond, time.Second, 56)
	if !ok {
		t.Fatal("expected ok=true from fake engine")
	}
	if len(rtts) != 2 || len(rtts[0]) != 3 || len(rtts[1]) != 3 {
		t.Fatalf("unexpected shape: %v", rtts)
	}
	if rtts[0][0] != 0.12 || rtts[0][2] != -1 {
		t.Fatalf("row 0 mismatch: %v", rtts[0])
	}
	if rtts[1][0] != 1.5 || rtts[1][1] != -1 || rtts[1][2] != -1 {
		t.Fatalf("row 1 padding mismatch: %v", rtts[1])
	}
}

func TestRunPingEngineFallbackOnErrors(t *testing.T) {
	ips := []*net.IPAddr{{IP: net.ParseIP("127.0.0.1")}, {IP: net.ParseIP("127.0.0.2")}}

	cases := []struct {
		name   string
		script string
	}{
		{"nonzero_exit", `exit 2`},
		{"invalid_json", `echo 'not-json'`},
		{"row_count_mismatch", `echo '{"rtts":[[0.1]]}'`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resetEngineState()
			t.Setenv("PINGMESH_PROBE_ENGINE", "")
			t.Setenv("PMPROBE_BIN", makeFakeProbe(t, tc.script))
			if rtts, ok := RunPingEngine(ips, 1, time.Millisecond, time.Second, 56); ok || rtts != nil {
				t.Fatalf("%s expected fallback ok=false, got ok=%v rtts=%v", tc.name, ok, rtts)
			}
		})
	}

	// 空输入边界
	resetEngineState()
	t.Setenv("PINGMESH_PROBE_ENGINE", "")
	t.Setenv("PMPROBE_BIN", makeFakeProbe(t, `echo '{"rtts":[]}'`))
	if _, ok := RunPingEngine(nil, 2, time.Millisecond, time.Second, 56); ok {
		t.Fatal("empty ips should return ok=false")
	}
	if _, ok := RunPingEngine(ips, 0, time.Millisecond, time.Second, 56); ok {
		t.Fatal("count=0 should return ok=false")
	}
}

func TestPingHelpers(t *testing.T) {
	if got := clampPayloadSize(1); got != 8 {
		t.Fatalf("clamp min = %d, want 8", got)
	}
	if got := clampPayloadSize(5000); got != 1472 {
		t.Fatalf("clamp max = %d, want 1472", got)
	}
	if got := clampPayloadSize(64); got != 64 {
		t.Fatalf("clamp mid = %d, want 64", got)
	}

	seen := map[uint64]bool{}
	for i := 0; i < 1000; i++ {
		id, sq, k := nextICMPIdSeq()
		if id&0x1 == 0 {
			t.Fatalf("id should have lowest bit set, got %d", id)
		}
		if k != pingKey(id, sq) {
			t.Fatalf("key mismatch")
		}
		if seen[k] {
			t.Fatalf("duplicate key %d", k)
		}
		seen[k] = true
	}

	// 空批量边界不触发 socket
	if r := RunPingBatchPaced(nil, 3, time.Millisecond, time.Second, 56); len(r) != 0 {
		t.Fatalf("expected empty result, got %v", r)
	}
	r := RunPingBatchPaced([]*net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}, 0, time.Millisecond, time.Second, 56)
	if len(r) != 1 || len(r[0]) != 0 {
		t.Fatalf("expected [[]] for count=0, got %v", r)
	}
}
