package funcs

import (
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/cihub/seelog"
	"github.com/zenlenet/pingmesh/src/g"
)

func parseF(s string) float64 {
	f, _ := strconv.ParseFloat(strings.TrimSpace(s), 64)
	return f
}

func trimFloat(v float64) string {
	if v == float64(int64(v)) {
		return strconv.FormatInt(int64(v), 10)
	}
	return strconv.FormatFloat(v, 'f', 1, 64)
}

// 专线告警的动态基线：每条链路近 24 小时的正常延迟均值（排除丢包满格的样本）。
// 与矩阵热力图同源，供“相对基线涨幅”告警使用，让长途/本地链路各按自身常态判定，
// 而不是用同一个绝对阈值一刀切。基线变化很慢，缓存 5 分钟，避免每轮判定重算全量聚合。
var (
	alertBaselineMu    sync.Mutex
	alertBaselineCache map[string]float64
	alertBaselineAt    time.Time
)

func refreshBaselineLocked() {
	out := map[string]float64{}
	defer func() { alertBaselineCache, alertBaselineAt = out, time.Now() }()
	if g.Db == nil {
		return
	}
	targets := g.SnapshotSelfCfg().Ping
	if len(targets) == 0 {
		return
	}
	baseStart := time.Now().Add(-24 * time.Hour).Format("2006-01-02 15:04")
	baseEnd := time.Now().Format("2006-01-02 15:04")
	args := make([]interface{}, 0, len(targets)+2)
	for _, t := range targets {
		args = append(args, t)
	}
	args = append(args, baseStart, baseEnd)
	in := strings.TrimSuffix(strings.Repeat("?,", len(targets)), ",")
	q := "select target, avg(avgdelay) from pinglog where target in (" + in + ") and logtime >= ? and logtime <= ? and avgdelay > 0 and losspk < 100 group by target"
	if g.RollupCovers(baseStart) {
		q = "select target, sum(sum_avg)/sum(n_ok) from pinglog_5m where target in (" + in + ") and bucket >= ? and bucket <= ? and n_ok > 0 group by target"
	}
	rows, err := g.Db.Query(q, args...)
	if err != nil {
		seelog.Error("[func:refreshBaseline] ", err)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var target string
		var base float64
		if rows.Scan(&target, &base) == nil && base > 0 {
			out[target] = base
		}
	}
}

// TargetBaseline 返回某目标近 24h 延迟基线(ms); 无足够历史返回 0。
func TargetBaseline(target string) float64 {
	alertBaselineMu.Lock()
	defer alertBaselineMu.Unlock()
	if alertBaselineCache == nil || time.Since(alertBaselineAt) >= 5*time.Minute {
		refreshBaselineLocked()
	}
	return alertBaselineCache[target]
}

// effectiveDelayThreshold 融合“绝对上限”与“相对基线涨幅”，得到本条链路实际生效的延迟阈值(ms)。
//   - Thdavgdelay  绝对上限：无论基线多低，越过即判异常（长途链路的硬顶）。
//   - Thdriseprct  相对基线涨幅%：延迟 ≥ 基线×(1+涨幅/100) 即判异常（本地/低延迟链路按自身常态判定）。
//
// 任一条件满足即触发，等价于取两者中“更低的正阈值”。两者皆未配置或基线不足时，回退纯绝对阈值。
func EffectiveDelayThreshold(absThd, risePct, baseline float64) float64 {
	rel := 0.0
	if risePct > 0 && baseline > 0 {
		rel = baseline * (1 + risePct/100)
	}
	switch {
	case absThd > 0 && rel > 0:
		if rel < absThd {
			return rel
		}
		return absThd
	case rel > 0:
		return rel
	default:
		return absThd
	}
}

// resolveRule 结合目标的动态基线，把规则里的 Thdavgdelay 替换为“绝对上限 + 相对基线涨幅”融合后的生效阈值。
// 返回副本，不改动原规则；其余字段(丢包/抖动/窗口/次数)原样保留。
func resolveRule(rule map[string]string, target string) map[string]string {
	if rule == nil {
		return rule
	}
	risePct := parseF(rule["Thdriseprct"])
	if risePct <= 0 {
		return rule // 未启用相对基线：保持原绝对阈值语义，零行为变更
	}
	absThd := parseF(rule["Thdavgdelay"])
	baseline := TargetBaseline(target)
	eff := EffectiveDelayThreshold(absThd, risePct, baseline)
	if eff <= 0 || eff == absThd {
		return rule
	}
	out := make(map[string]string, len(rule)+1)
	for k, v := range rule {
		out[k] = v
	}
	out["Thdavgdelay"] = trimFloat(eff)
	out["_baseline"] = trimFloat(baseline)
	return out
}
