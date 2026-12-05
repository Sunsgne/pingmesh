package tsdb

import (
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestChunkCodecRoundtripAndCompression(t *testing.T) {
	// 构造一整天(8640 条 10s 样本)的仿真专线探测序列
	base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.Local).Unix()
	samples := make([]Sample, 8640)
	for i := range samples {
		loss := 0.0
		if i%500 == 0 {
			loss = 100.0
		}
		samples[i] = Sample{
			Ts:       base + int64(i)*10,
			AvgDelay: 68.42 + float64(i%7)*0.05,
			MinDelay: 67.90 + float64(i%5)*0.03,
			MaxDelay: 69.80 + float64(i%9)*0.08,
			LossPk:   loss,
			Jitter:   0.18 + float64(i%4)*0.02,
		}
	}

	frame, hdr, err := encodeChunk(samples)
	if err != nil {
		t.Fatalf("encodeChunk failed: %v", err)
	}
	rawBytes := len(samples) * 48
	ratio := float64(rawBytes) / float64(len(frame))
	t.Logf("8640 samples: raw=%dB compressed=%dB ratio=%.1fx", rawBytes, len(frame), ratio)
	if ratio < 5.0 {
		t.Fatalf("compression ratio too low: %.2fx", ratio)
	}

	gotHdr, err := decodeChunkHeader(frame[:chunkHeaderSize])
	if err != nil {
		t.Fatalf("decodeChunkHeader failed: %v", err)
	}
	if gotHdr.Count != 8640 || gotHdr.MinTs != base || gotHdr.MaxTs != base+86390 {
		t.Fatalf("header mismatch: %+v", gotHdr)
	}
	gotSamples, err := decodeChunkPayload(gotHdr, frame[chunkHeaderSize:])
	if err != nil {
		t.Fatalf("decodeChunkPayload failed: %v", err)
	}
	if len(gotSamples) != len(samples) {
		t.Fatalf("len=%d want %d", len(gotSamples), len(samples))
	}
	// 无损校验: 逐条比特级一致
	for i := range samples {
		if gotSamples[i] != samples[i] {
			t.Fatalf("sample %d mismatch: got %+v want %+v", i, gotSamples[i], samples[i])
		}
	}

	// CRC 损坏检测
	corrupted := append([]byte(nil), frame[chunkHeaderSize:]...)
	corrupted[len(corrupted)/2] ^= 0xff
	if _, err := decodeChunkPayload(hdr, corrupted); err != errBadCRC {
		t.Fatalf("expected errBadCRC, got %v", err)
	}
}

func TestStoreWALRecoveryAndMultiDayQuery(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	s.flushThreshold = 1000 // 不自动刷盘, 专门测试 WAL 崩溃恢复

	t0 := time.Date(2026, 12, 4, 23, 59, 40, 0, time.Local).Unix()
	pts := []Point{
		{Target: "10.100.1.9", Sample: Sample{Ts: t0, AvgDelay: 70.1, MinDelay: 69.5, MaxDelay: 71.0, LossPk: 0, Jitter: 0.2}},
		{Target: "10.100.1.9", Sample: Sample{Ts: t0 + 10, AvgDelay: 70.3, MinDelay: 69.8, MaxDelay: 71.2, LossPk: 0, Jitter: 0.3}},
		// 跨过午夜到 12 月 5 日
		{Target: "10.100.1.9", Sample: Sample{Ts: t0 + 30, AvgDelay: 70.5, MinDelay: 70.0, MaxDelay: 71.5, LossPk: 1.5, Jitter: 0.4}},
	}
	if err := s.AppendBatch(pts); err != nil {
		t.Fatal(err)
	}
	// 模拟崩溃: 直接关闭 walFile 而不调用 Flush
	_ = s.walFile.Close()
	s.walFile = nil

	// 重新打开: WAL 必须恢复全部 3 条样本
	s2, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()

	got, err := s2.Query("10.100.1.9", t0, t0+60)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 3 {
		t.Fatalf("WAL recovery got %d samples, want 3", len(got))
	}

	// 刷盘后跨两天查询
	if err := s2.Flush(); err != nil {
		t.Fatal(err)
	}
	got2, err := s2.Query("10.100.1.9", t0, t0+60)
	if err != nil {
		t.Fatal(err)
	}
	if len(got2) != 3 || got2[0].Ts != t0 || got2[2].Ts != t0+30 {
		t.Fatalf("multi-day query mismatch: %+v", got2)
	}
}

func TestQueryAggFastPathMatchesRaw(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.flushThreshold = 30 // 每 30 条(5 分钟)落一个块

	// 写入 2 小时(720 条 10s 样本)
	start := time.Date(2026, 12, 5, 10, 0, 0, 0, time.Local).Unix()
	for i := 0; i < 720; i++ {
		loss := 0.0
		if i == 100 {
			loss = 100.0 // 全丢包样本: 不参与延迟统计, 参与丢包统计
		}
		pt := Point{
			Target: "10.100.1.12",
			Sample: Sample{
				Ts:       start + int64(i)*10,
				AvgDelay: 30.0 + float64(i%10),
				MinDelay: 29.0,
				MaxDelay: 35.0 + float64(i%5),
				LossPk:   loss,
				Jitter:   0.5,
			},
		}
		if err := s.AppendBatch([]Point{pt}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Flush(); err != nil {
		t.Fatal(err)
	}

	// 按 1 小时步长聚合: 每个 5 分钟块完全落入单桶, 应触发零解压快路径
	aggs, n, err := s.QueryAgg("10.100.1.12", start, start+7200, 3600)
	if err != nil {
		t.Fatal(err)
	}
	if n != 720 {
		t.Fatalf("total points = %d, want 720", n)
	}
	st := s.Stats()
	if st.FastSkips == 0 {
		t.Fatalf("expected header-only fast skips > 0, got %+v", st)
	}

	// 与原始逐条 Query 手算对比, 精度必须一致
	raw, _ := s.Query("10.100.1.12", start, start+7200)
	var rawSumAvg, rawSumLoss float64
	rawNOK := 0
	for _, pt := range raw {
		if pt.Ts < start+3600 {
			rawSumLoss += pt.LossPk
			if pt.LossPk < 100 {
				rawNOK++
				rawSumAvg += pt.AvgDelay
			}
		}
	}
	if aggs[0].NAvg != rawNOK || math.Abs(aggs[0].SumAvg-rawSumAvg) > 1e-6 || math.Abs(aggs[0].SumLoss-rawSumLoss) > 1e-6 {
		t.Fatalf("fast-path mismatch: got %+v, want nOK=%d sumAvg=%v sumLoss=%v", aggs[0], rawNOK, rawSumAvg, rawSumLoss)
	}
}

func TestPruneAndConcurrency(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	// 伪造一个 40 天前的旧分区目录 + 今天目录
	oldDay := time.Now().In(time.Local).AddDate(0, 0, -40).Format("20060102")
	today := time.Now().In(time.Local).Format("20060102")
	_ = os.MkdirAll(filepath.Join(dir, oldDay), 0755)
	_ = os.MkdirAll(filepath.Join(dir, today), 0755)
	s.SetLiveFrom(time.Now().AddDate(0, 0, -40).Unix())

	removed, err := s.Prune(30)
	if err != nil || removed != 1 {
		t.Fatalf("Prune(30) removed=%d err=%v, want 1", removed, err)
	}
	if s.Covers(time.Now().AddDate(0, 0, -35).Unix()) {
		t.Fatal("Prune must advance liveFrom so pruned range is no longer reported as covered")
	}
	if _, err := os.Stat(filepath.Join(dir, oldDay)); !os.IsNotExist(err) {
		t.Fatal("old day dir should be removed")
	}
	if _, err := os.Stat(filepath.Join(dir, today)); err != nil {
		t.Fatal("today dir should remain")
	}

	// 并发读写+频繁 Flush 竞态测试(确保 Flush 期间查询绝不丢点)
	now := time.Now().Unix()
	_ = s.AppendBatch([]Point{{Target: "10.0.0.9", Sample: Sample{Ts: now, AvgDelay: 12.3}}})
	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		for i := 1; i <= 50; i++ {
			_ = s.AppendBatch([]Point{{Target: "10.0.0.9", Sample: Sample{Ts: now + int64(i)*10, AvgDelay: 12.3}}})
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 20; i++ {
			_ = s.Flush()
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 40; i++ {
			pts, _ := s.Query("10.0.0.9", now, now+1000)
			if len(pts) == 0 {
				t.Errorf("Query dropped existing sample during concurrent Flush!")
			}
			_, _, _ = s.QueryAgg("10.0.0.9", now, now+1000, 60)
			_ = s.Stats()
		}
	}()
	wg.Wait()
}

func TestRemoteWriterPush(t *testing.T) {
	var hits int32
	var lastBody string
	var mu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		lastBody = string(b)
		mu.Unlock()
		atomic.AddInt32(&hits, 1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	rw := NewRemoteWriter(srv.URL, "secret-tok")
	rw.Enqueue([]Point{{Target: "10.100.1.9", Sample: Sample{Ts: 1700000000, AvgDelay: 12.5, LossPk: 0}}})

	deadline := time.Now().Add(2 * time.Second)
	for atomic.LoadInt32(&hits) == 0 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	rw.Close()
	if atomic.LoadInt32(&hits) != 1 {
		t.Fatalf("expected 1 remote push, got %d", hits)
	}
	mu.Lock()
	body := lastBody
	mu.Unlock()
	if !strings.Contains(body, `pingmesh_tsdb_avg_delay_ms{target="10.100.1.9"} 12.5 1700000000000`) {
		t.Fatalf("unexpected remote payload: %s", body)
	}
}
