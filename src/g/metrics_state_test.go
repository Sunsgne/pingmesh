package g

import (
	"sync"
	"testing"
	"time"
)

func TestProbeSnapshotCopyAndConcurrency(t *testing.T) {
	now := time.Now()
	in := ProbeSnapshot{
		At:           now,
		CycleSeconds: 9.85,
		Targets:      2,
		EngineActive: true,
		Results: []ProbeResult{
			{Target: "10.0.0.1", St: PingSt{AvgDelay: 12.5, LossPk: 0, SendPk: 100, RevcPk: 100}},
			{Target: "10.0.0.2", St: PingSt{AvgDelay: 45.2, LossPk: 1.5, SendPk: 100, RevcPk: 98}},
		},
	}
	SetProbeSnapshot(in)

	got := GetProbeSnapshot()
	if got.Targets != 2 || !got.EngineActive || len(got.Results) != 2 {
		t.Fatalf("unexpected snapshot: %+v", got)
	}
	// 修改返回切片不应污染内部快照
	got.Results[0].Target = "mutated"
	got2 := GetProbeSnapshot()
	if got2.Results[0].Target != "10.0.0.1" {
		t.Fatalf("snapshot not defensively copied: %+v", got2.Results[0])
	}

	// 并发读写竞态检测
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(2)
		go func(n int) {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				SetProbeSnapshot(ProbeSnapshot{
					At:           time.Now(),
					Targets:      n,
					EngineActive: j%2 == 0,
					Results:      []ProbeResult{{Target: "10.0.0.1"}},
				})
			}
		}(i)
		go func() {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				_ = GetProbeSnapshot()
			}
		}()
	}
	wg.Wait()
}
