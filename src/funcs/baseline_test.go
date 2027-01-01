package funcs

import "testing"

func TestEffectiveDelayThreshold(t *testing.T) {
	cases := []struct {
		name               string
		abs, rise, baseline float64
		want               float64
	}{
		// 仅绝对阈值：无相对涨幅或无基线时回退绝对值
		{"abs only, no rise", 200, 0, 50, 200},
		{"rise but no baseline", 200, 80, 0, 200},
		// 本地低延迟专线：基线 15ms, 涨幅 80% → 相对阈值 27ms, 远低于绝对 200, 取相对(更敏感)
		{"metro line uses relative", 200, 80, 15, 27},
		// 长途链路：基线 180ms, 涨幅 80% → 相对 324ms, 高于绝对 200, 取绝对(硬顶兜底)
		{"long haul keeps abs ceiling", 200, 80, 180, 200},
		// 无绝对阈值仅相对
		{"relative only", 0, 100, 20, 40},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := EffectiveDelayThreshold(c.abs, c.rise, c.baseline)
			if got != c.want {
				t.Fatalf("EffectiveDelayThreshold(%v,%v,%v) = %v, want %v", c.abs, c.rise, c.baseline, got, c.want)
			}
		})
	}
}

func TestResolveRuleBackwardCompatible(t *testing.T) {
	// 未配置相对涨幅：返回原规则本身(零行为变更, 不触碰绝对阈值语义)
	rule := map[string]string{"Thdavgdelay": "200", "Thdloss": "30"}
	got := resolveRule(rule, "1.2.3.4")
	if got["Thdavgdelay"] != "200" {
		t.Fatalf("expected unchanged abs threshold, got %v", got["Thdavgdelay"])
	}
}
