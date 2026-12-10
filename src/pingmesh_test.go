package main

import (
	"testing"
	"time"
)

func TestClockSteppedBack(t *testing.T) {
	prev := time.Date(2026, 11, 5, 13, 17, 40, 0, time.Local)
	now := time.Date(2026, 11, 5, 6, 24, 50, 0, time.Local)
	if !clockSteppedBack(prev, now, 10*time.Second) {
		t.Fatal("a multi-hour step backward must restart the scheduler")
	}
	if clockSteppedBack(prev, prev.Add(2*time.Second), 2*time.Second) {
		t.Fatal("a normal tick is not a step backward")
	}
	if clockSteppedBack(prev, prev.Add(time.Hour), 2*time.Second) {
		t.Fatal("a forward step still lets cron catch up")
	}
	if clockSteppedBack(prev, prev, 0) {
		t.Fatal("zero elapsed is not a step")
	}
}

func TestClockSteppedForwardAndBackward(t *testing.T) {
	prev := time.Date(2026, 12, 10, 6, 24, 9, 0, time.Local)
	if stepped, delta := clockStepped(prev, prev.Add(9*time.Hour), 2*time.Second); !stepped || delta <= 0 {
		t.Fatalf("large forward step must restart scheduler, got stepped=%v delta=%v", stepped, delta)
	}
	if stepped, delta := clockStepped(prev, prev.Add(-9*time.Hour), 2*time.Second); !stepped || delta >= 0 {
		t.Fatalf("large backward step must restart scheduler, got stepped=%v delta=%v", stepped, delta)
	}
	if stepped, _ := clockStepped(prev, prev.Add(5*time.Second), 2*time.Second); stepped {
		t.Fatal("small 3s forward drift should not restart scheduler")
	}
}
