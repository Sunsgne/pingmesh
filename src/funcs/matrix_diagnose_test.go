package funcs

import (
	"strings"
	"testing"
	"time"
)

func buildFullMesh(nodes []string, isBad func(from, to string) (bool, string)) []meshCell {
	cells := make([]meshCell, 0, len(nodes)*(len(nodes)-1))
	for _, a := range nodes {
		for _, b := range nodes {
			if a == b {
				continue
			}
			bad, detail := isBad(a, b)
			loss := 0.0
			delay := 25.0
			if bad {
				loss = 10.0
				delay = 90.0
			}
			cells = append(cells, meshCell{
				FromIP: a, FromName: a, ToIP: b, ToName: b,
				OK: !bad, Delay: delay, Loss: loss, Detail: detail,
			})
		}
	}
	return cells
}

// 生产真实痛点 1：多节点同时故障（HKG-EQHK2 + PVG-SJHL + TPE-EQTPE 并发异常，过去会摆烂糊出 20+ 条点对）
func TestDiagnoseMatrixMultiNodeConcurrent(t *testing.T) {
	nodes := []string{
		"HKG-EQHK2", "PVG-SJHL", "TPE-EQTPE", "SIN-EQSG2", "CAN-XXG",
		"CAN-HXY", "PEK-BJHK", "LAX-CORESITE", "FRA-EQFRA5", "TYO-EQTY7",
		"TYO-EQTY8", "SZX-SZX", "HKG-EQHK1", "HKG-EQHK3",
	}
	badSet := map[string]bool{
		// HKG-EQHK2 双向影响 4 个对端
		"HKG-EQHK2|SIN-EQSG2": true, "SIN-EQSG2|HKG-EQHK2": true,
		"HKG-EQHK2|CAN-XXG":   true, "CAN-XXG|HKG-EQHK2":   true,
		"HKG-EQHK2|FRA-EQFRA5": true, "FRA-EQFRA5|HKG-EQHK2": true,
		"HKG-EQHK2|TYO-EQTY7": true, "TYO-EQTY7|HKG-EQHK2": true,
		// PVG-SJHL 双向影响 4 个对端
		"PVG-SJHL|PEK-BJHK": true, "PEK-BJHK|PVG-SJHL": true,
		"PVG-SJHL|SZX-SZX":  true, "SZX-SZX|PVG-SJHL":  true,
		"PVG-SJHL|TYO-EQTY8": true, "TYO-EQTY8|PVG-SJHL": true,
		"PVG-SJHL|CAN-HXY":  true, "CAN-HXY|PVG-SJHL":  true,
		// TPE-EQTPE 出向影响 3 个对端
		"TPE-EQTPE|LAX-CORESITE": true,
		"TPE-EQTPE|HKG-EQHK1":    true,
		"TPE-EQTPE|HKG-EQHK3":    true,
	}
	cells := buildFullMesh(nodes, func(a, b string) (bool, string) {
		if badSet[a+"|"+b] {
			return true, "丢包 8.8% ≥ 1%（观测 2 次）"
		}
		return false, ""
	})

	diag := DiagnoseMatrix(cells, nil)
	if len(diag.Suspects) != 3 {
		t.Fatalf("expected 3 node suspects, got %d: %+v", len(diag.Suspects), diag.Suspects)
	}
	found := map[string]string{}
	for _, s := range diag.Suspects {
		found[s.Node] = s.Kind
	}
	if found["HKG-EQHK2"] != "node_both" {
		t.Fatalf("expected HKG-EQHK2=node_both, got %v", found)
	}
	if found["PVG-SJHL"] != "node_both" {
		t.Fatalf("expected PVG-SJHL=node_both, got %v", found)
	}
	if found["TPE-EQTPE"] != "node_out" {
		t.Fatalf("expected TPE-EQTPE=node_out, got %v", found)
	}
	if strings.Contains(diag.Summary, "不能收成一个节点") {
		t.Fatalf("should never emit legacy fallback text: %s", diag.Summary)
	}
	if !strings.HasPrefix(diag.Headline, "节点 ") {
		t.Fatalf("unexpected headline: %s", diag.Headline)
	}
}

// 生产真实痛点 2：#1205-224553 HKG-EQHK2 出向到 LAX 和 FRA 均丢包，但反向全正常且目标其余方向全正常
func TestDiagnoseMatrixSingleNodeOutboundTwoPeers(t *testing.T) {
	nodes := []string{"HKG-EQHK2", "LAX-CORESITE", "FRA-EQFRA5", "SIN-EQSG2", "CAN-XXG", "TYO-EQTY7"}
	cells := buildFullMesh(nodes, func(a, b string) (bool, string) {
		if a == "HKG-EQHK2" && (b == "LAX-CORESITE" || b == "FRA-EQFRA5") {
			return true, "丢包 1.5% ≥ 1%（观测 2 次）"
		}
		return false, ""
	})
	diag := DiagnoseMatrix(cells, nil)
	if len(diag.Suspects) != 1 || diag.Suspects[0].Kind != "node_out" || diag.Suspects[0].Node != "HKG-EQHK2" {
		t.Fatalf("expected HKG-EQHK2 node_out, got %+v", diag.Suspects)
	}
	if !strings.Contains(diag.Headline, "HKG-EQHK2") || !strings.Contains(diag.Headline, "出向") {
		t.Fatalf("unexpected headline: %s", diag.Headline)
	}
}

// 单节点入向异常：多个源节点去往目标异常，但反向正常
func TestDiagnoseMatrixSingleNodeInbound(t *testing.T) {
	nodes := []string{"TPE-EQTPE", "SIN-EQSG2", "CAN-XXG", "PEK-BJHK", "TYO-EQTY7"}
	cells := buildFullMesh(nodes, func(a, b string) (bool, string) {
		if b == "TPE-EQTPE" && (a == "SIN-EQSG2" || a == "CAN-XXG" || a == "PEK-BJHK") {
			return true, "丢包 12% ≥ 1%（观测 2 次）"
		}
		return false, ""
	})
	diag := DiagnoseMatrix(cells, nil)
	if len(diag.Suspects) != 1 || diag.Suspects[0].Kind != "node_in" || diag.Suspects[0].Node != "TPE-EQTPE" {
		t.Fatalf("expected TPE-EQTPE node_in, got %+v", diag.Suspects)
	}
	if !strings.Contains(diag.Headline, "入向") {
		t.Fatalf("expected 入向 in headline: %s", diag.Headline)
	}
}

// 生产真实痛点 3：同一根因节点在 3 分钟内分批触发多轮告警，应归并进同一事件不再连发 @all 刷屏
func TestSettleEventsMergesSameRootNodeWithin3Min(t *testing.T) {
	sent := resetEvents(t)
	nodes := []string{"HKG-EQHK2", "SIN-EQSG2", "CAN-XXG", "FRA-EQFRA5", "LAX-CORESITE", "TYO-EQTY7"}
	t0 := time.Date(2026, 12, 5, 20, 15, 0, 0, time.Local)

	// 第 1 轮：HKG-EQHK2 出向到 SIN + CAN 异常 -> 开 1 个事件，RootNodes=[HKG-EQHK2]
	cells1 := buildFullMesh(nodes, func(a, b string) (bool, string) {
		if a == "HKG-EQHK2" && (b == "SIN-EQSG2" || b == "CAN-XXG") {
			return true, "丢包 5%"
		}
		return false, ""
	})
	settleEvents(sweepDelta{
		newBad: []pendingNotify{
			badLink("HKG-EQHK2", "SIN-EQSG2"),
			badLink("HKG-EQHK2", "CAN-XXG"),
		},
		present: map[string]bool{
			"HKG-EQHK2|SIN-EQSG2": true, "HKG-EQHK2|CAN-XXG": true,
			"HKG-EQHK2|FRA-EQFRA5": true, "HKG-EQHK2|LAX-CORESITE": true,
		},
		cells: cells1, now: t0, remind: 30 * time.Minute,
	})
	if len(openEvents) != 1 || len(*sent) != 1 {
		t.Fatalf("expected 1 open event & 1 notify after wave 1, got events=%d sent=%d", len(openEvents), len(*sent))
	}

	// 第 2 轮（90 秒后）：同一根因节点 HKG-EQHK2 扩散到 FRA + LAX -> 必须归并进同一事件，不新开事件不重复 @all！
	cells2 := buildFullMesh(nodes, func(a, b string) (bool, string) {
		if a == "HKG-EQHK2" && (b == "SIN-EQSG2" || b == "CAN-XXG" || b == "FRA-EQFRA5" || b == "LAX-CORESITE") {
			return true, "丢包 8%"
		}
		return false, ""
	})
	settleEvents(sweepDelta{
		newBad: []pendingNotify{
			badLink("HKG-EQHK2", "FRA-EQFRA5"),
			badLink("HKG-EQHK2", "LAX-CORESITE"),
		},
		present: map[string]bool{
			"HKG-EQHK2|SIN-EQSG2": true, "HKG-EQHK2|CAN-XXG": true,
			"HKG-EQHK2|FRA-EQFRA5": true, "HKG-EQHK2|LAX-CORESITE": true,
		},
		cells: cells2, now: t0.Add(90 * time.Second), remind: 30 * time.Minute,
	})
	if len(openEvents) != 1 || len(*sent) != 1 {
		t.Fatalf("expected wave 2 to merge into the same event without extra alert (events=%d sent=%d)", len(openEvents), len(*sent))
	}
	for _, ev := range openEvents {
		if len(ev.Members) != 4 {
			t.Fatalf("expected merged event to have 4 members, got %d", len(ev.Members))
		}
		if !strings.Contains(ev.Headline, "HKG-EQHK2") {
			t.Fatalf("unexpected merged headline: %s", ev.Headline)
		}
	}
}
