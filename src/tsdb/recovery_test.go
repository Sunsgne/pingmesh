package tsdb

import (
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func samplesAt(base int64, n int) []Point {
	out := make([]Point, n)
	for i := range out {
		out[i] = Point{Target: "10.0.0.1", Sample: Sample{Ts: base + int64(i)*10, MaxDelay: 2, MinDelay: 1, AvgDelay: 1.5}}
	}
	return out
}

func countAgg(t *testing.T, s *Store, from, to int64) int {
	t.Helper()
	_, n, err := s.QueryAgg("10.0.0.1", from, to, 10)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

// 块已落盘但 WAL 未截断时崩溃, 且文件尾部留有半个块: 重启后不重复计数, 后续写入仍可读
func TestRestartAfterCrashBetweenFlushAndTruncate(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	base := time.Now().Truncate(time.Hour).Unix() - 7200
	if err := s.AppendBatch(samplesAt(base, 5)); err != nil {
		t.Fatal(err)
	}
	wal, _ := os.ReadFile(filepath.Join(dir, "wal.log"))
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "wal.log"), wal, 0644); err != nil {
		t.Fatal(err)
	}
	fp := filepath.Join(dir, dayKey(base), targetFileName("10.0.0.1"))
	block, _ := os.ReadFile(fp)
	if err := os.WriteFile(fp, append(block, block[:len(block)/2]...), 0644); err != nil {
		t.Fatal(err)
	}

	s, err = Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if n := countAgg(t, s, base, base+3600); n != 5 {
		t.Fatalf("after restart: %d samples, want 5", n)
	}
	if err := s.AppendBatch(samplesAt(base+50, 3)); err != nil {
		t.Fatal(err)
	}
	if err := s.Flush(); err != nil {
		t.Fatal(err)
	}
	if n := countAgg(t, s, base, base+3600); n != 8 {
		t.Fatalf("after next flush: %d samples, want 8", n)
	}
}

// 某一天写入失败: 其余日期不得重复计数, 恢复后补写成功
func TestPartialFlushFailureDoesNotDoubleCount(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	now := time.Now()
	day2 := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.Local)
	base := day2.Unix() - 30
	if err := s.AppendBatch(samplesAt(base, 6)); err != nil {
		t.Fatal(err)
	}
	blocker := filepath.Join(dir, dayKey(day2.Unix()))
	if err := os.WriteFile(blocker, nil, 0644); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := s.Flush(); err == nil {
			t.Fatal("expected flush error")
		}
		if n := countAgg(t, s, base, base+600); n != 6 {
			t.Fatalf("after failed flush: %d samples, want 6", n)
		}
	}
	os.Remove(blocker)
	if err := s.Flush(); err != nil {
		t.Fatal(err)
	}
	if n := countAgg(t, s, base, base+600); n != 6 {
		t.Fatalf("after recovery: %d samples, want 6", n)
	}
	if fi, _ := os.Stat(filepath.Join(dir, "wal.log")); fi.Size() != 0 {
		t.Fatalf("wal not truncated: %d", fi.Size())
	}
}

func TestHugeRangeOnlyListsExistingDays(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ts := time.Now().Unix()
	_ = s.AppendBatch(samplesAt(ts, 1))
	_ = s.Flush()
	if k := s.dayKeysInRange(math.MinInt32*1000, math.MaxInt32*100); len(k) != 1 {
		t.Fatalf("got %d day keys, want 1", len(k))
	}
}
