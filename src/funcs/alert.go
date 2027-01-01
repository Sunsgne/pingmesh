package funcs

import (
	"crypto/tls"
	"encoding/json"
	"net/smtp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/cihub/seelog"
	"github.com/zenlenet/pingmesh/src/g"
	"github.com/zenlenet/pingmesh/src/nettools"
	_ "modernc.org/sqlite"
)

// incidentState 每条链路本次故障的过程状态(用于提醒/确认联动/时长统计)
type incidentState struct {
	BadSince     time.Time
	LastNotify   time.Time
	MutedSkip    bool      // 屏蔽期间漏发过告警
	AckedUntil   time.Time // 确认后暂停重复提醒至该时刻(24h), 仍未恢复则继续提醒
	HealthySince time.Time // 窗口已恢复、尚未发恢复通知的起始时间
}

var (
	incidentMu sync.Mutex
	incidents  = map[string]*incidentState{}
)

func incidentOf(addr string) *incidentState {
	incidentMu.Lock()
	defer incidentMu.Unlock()
	st, ok := incidents[addr]
	if !ok {
		st = &incidentState{}
		incidents[addr] = st
	}
	return st
}

// incidentGetOrNewLocked 必须在持有 incidentMu 时调用, 返回(必要时新建)链路的事件状态。
func incidentGetOrNewLocked(key string) *incidentState {
	st, ok := incidents[key]
	if !ok {
		st = &incidentState{}
		incidents[key] = st
	}
	return st
}

// incidentSetBadSinceIfZero 在 incidentMu 下把首次故障时刻补齐(重启恢复未结单事件时用),
// 避免与 MasterAlertSweep 对同一 incidentState 字段并发读写产生数据竞争。
func incidentSetBadSinceIfZero(key string, t time.Time) {
	incidentMu.Lock()
	defer incidentMu.Unlock()
	st := incidentGetOrNewLocked(key)
	if st.BadSince.IsZero() {
		st.BadSince = t
	}
}

// AckIncident 告警被确认时调用: 暂停该故障的重复提醒24小时
// (有人在处理, 别吵; 24小时后仍未恢复则继续提醒, 恢复后自动重置)
func AckIncident(target string) {
	incidentMu.Lock()
	if st, ok := incidents[target]; ok {
		st.AckedUntil = time.Now().Add(24 * time.Hour)
	}
	incidentMu.Unlock()
	ackEventsForTarget(target)
}

func fmtDur(d time.Duration) string {
	d = d.Round(time.Minute)
	h := int(d.Hours())
	m := int(d.Minutes()) % 60
	if h > 0 {
		return strconv.Itoa(h) + " 小时 " + strconv.Itoa(m) + " 分钟"
	}
	return strconv.Itoa(m) + " 分钟"
}

// 告警判定每 10 秒触发一次; 上一轮没跑完就跳过, 避免多轮同时写 g.AlertStatus(并发写 map 会让进程崩溃)
var alertRunning int32

func StartAlert() {
	if !atomic.CompareAndSwapInt32(&alertRunning, 0, 1) {
		return
	}
	defer atomic.StoreInt32(&alertRunning, 0)
	seelog.Debug("[func:StartAlert] ", "starting run AlertCheck ")
	// 各节点只做本地判定与落库; 邮件/Webhook 统一由代理主节点 MasterAlertSweep 发送
	self := g.SnapshotSelfCfg()
	for _, v := range self.Topology {
		if v["Addr"] == self.Addr {
			continue
		}
		old, haskey := g.AlertStatus[v["Addr"]]
		sFlag := CheckAlertStatus(v)
		if sFlag {
			g.AlertStatus[v["Addr"]] = true
			if haskey && !old {
				seelog.Debug("[func:StartAlert] ", v["Addr"]+" Recovered (local, notify deferred to master)")
			}
			continue
		}
		if !haskey || old {
			seelog.Debug("[func:StartAlert] ", v["Addr"]+" Alert (local, notify deferred to master)")
			g.AlertStatus[v["Addr"]] = false
			l := newAlertLog(v)
			FillAlertClassification(&l, v)
			// MTR 每个目标要 10~25 秒; 放到后台做, 否则整个上联断开时一轮判定会跑好几分钟
			go func(l g.AlertLog, addr string) {
				l.Tracert = mtrJSON(addr)
				AlertStorage(l)
			}(l, v["Addr"])
			continue
		}
	}
	seelog.Debug("[func:StartAlert] ", "AlertCheck finish ")
}

// IsMuted 目标是否在屏蔽期内(屏蔽期间仍记录告警, 但不发通知)
func IsMuted(target string) bool {
	now := time.Now().Format("2006-01-02 15:04:05")
	var cnt int
	g.Db.QueryRow("SELECT count(1) FROM alertmute WHERE target = ? AND muteduntil > ?", target, now).Scan(&cnt)
	return cnt > 0
}

func newAlertLog(v map[string]string) g.AlertLog {
	self := g.SnapshotSelfCfg()
	l := g.AlertLog{}
	l.Fromname = self.Name
	l.Fromip = self.Addr
	l.Logtime = time.Unix(time.Now().Unix(), 0).Format("2006-01-02 15:04")
	l.Targetname = v["Name"]
	l.Targetip = v["Addr"]
	return l
}

// ClassifyAlert 根据规则与实测指标判定触发类型, 生成可读原因与稳定 Tag。
// types 取值: delay / loss / jitter (可多选, 用 + 连接)
func ClassifyAlert(fromIP, targetIP string, rule map[string]string, avg, loss, jitter float64) (alertType, reason, tag string) {
	thdDelay, _ := strconv.ParseFloat(rule["Thdavgdelay"], 64)
	thdLoss, _ := strconv.ParseFloat(rule["Thdloss"], 64)
	thdJitter := 0.0
	hasJitter := rule["Thdjitter"] != ""
	if hasJitter {
		thdJitter, _ = strconv.ParseFloat(rule["Thdjitter"], 64)
	}
	var kinds []string
	var parts []string
	if thdDelay > 0 && avg >= thdDelay {
		kinds = append(kinds, "delay")
		parts = append(parts, "延迟 "+formatMetric(avg)+"ms ≥ "+rule["Thdavgdelay"]+"ms")
	}
	if thdLoss > 0 && loss >= thdLoss {
		kinds = append(kinds, "loss")
		parts = append(parts, "丢包 "+formatMetric(loss)+"% ≥ "+rule["Thdloss"]+"%")
	}
	if hasJitter && jitter >= thdJitter {
		kinds = append(kinds, "jitter")
		parts = append(parts, "抖动 "+formatMetric(jitter)+"ms ≥ "+rule["Thdjitter"]+"ms")
	}
	if len(kinds) == 0 {
		kinds = append(kinds, "quality")
		parts = append(parts, "窗口均值 延迟 "+formatMetric(avg)+"ms / 丢包 "+formatMetric(loss)+"% / 抖动 "+formatMetric(jitter)+"ms，低于对应阈值")
	}
	alertType = strings.Join(kinds, "+")
	win := rule["Thdchecksec"]
	occ := rule["Thdoccnum"]
	reason = strings.Join(parts, "；")
	if win != "" && occ != "" {
		reason += "（窗口 " + win + "s / " + occ + " 次）"
	}
	// Tag: 主类型 + 源→目标, 同链路同类型故障共用, 便于识别复发
	primary := kinds[0]
	tag = strings.ToUpper(primary) + ":" + fromIP + "→" + targetIP
	return alertType, reason, tag
}

// WindowBreach 检测窗口内真正越过阈值的采样。告警文案用峰值和次数，不用低于阈值的窗口均值冒充触发值。
type WindowBreach struct {
	DelayMax, LossMax, JitterMax    float64
	DelayN, LossN, JitterN          int
	BadN                            int
	TailBadStreak                   int // 窗口尾部（最近）连续越界次数，用于过滤已自愈的瞬时毛刺
	MaxBadStreak                    int // 窗口内最长连续越界次数
	MeanDelay, MeanLoss, MeanJitter float64
	Samples                         int
}

// alertSustainEnabled 判断是否开启尾部持续性防抖（默认开启；Base.Alertsustain == -1 关闭退回纯计数模式）。
func alertSustainEnabled() bool {
	return g.GetBaseInt("Alertsustain") >= 0
}

// evalRuleWindow 单次 SQLite 查询同时完成窗口健康判定与越界统计(替代原先 CheckAlertStatus + windowBreach 两遍扫描)。
func evalRuleWindow(target string, rule map[string]string) (ok bool, b WindowBreach) {
	if g.Db == nil || target == "" {
		return true, b
	}
	rule = resolveRule(rule, target)
	sec, _ := strconv.Atoi(rule["Thdchecksec"])
	if sec <= 0 {
		sec = 60
	}
	occ, _ := strconv.Atoi(rule["Thdoccnum"])
	since := time.Now().Add(-time.Duration(sec) * time.Second).Format("2006-01-02 15:04:05")
	thdD, _ := strconv.ParseFloat(rule["Thdavgdelay"], 64)
	thdL, _ := strconv.ParseFloat(rule["Thdloss"], 64)
	thdJ, _ := strconv.ParseFloat(rule["Thdjitter"], 64)
	hasJ := strings.TrimSpace(rule["Thdjitter"]) != "" && thdJ > 0
	rows, err := g.Db.Query(`SELECT ifnull(avgdelay,0), ifnull(losspk,0), ifnull(jitter,0) FROM pinglog WHERE target = ? AND logtime >= ? ORDER BY logtime ASC`, target, since)
	if err != nil {
		// 数据库出错视为状态未知(返回 true)，避免引发全网误报风暴
		seelog.Error("[func:evalRuleWindow] ", err)
		return true, b
	}
	defer rows.Close()
	var sumD, sumL, sumJ float64
	curStreak := 0
	for rows.Next() {
		var d, l, j float64
		if rows.Scan(&d, &l, &j) != nil {
			continue
		}
		b.Samples++
		sumD += d
		sumL += l
		sumJ += j
		hit := false
		if thdD > 0 && d >= thdD {
			b.DelayN++
			hit = true
			if d > b.DelayMax {
				b.DelayMax = d
			}
		}
		if thdL > 0 && l >= thdL {
			b.LossN++
			hit = true
			if l > b.LossMax {
				b.LossMax = l
			}
		}
		if hasJ && j >= thdJ {
			b.JitterN++
			hit = true
			if j > b.JitterMax {
				b.JitterMax = j
			}
		}
		if hit {
			b.BadN++
			curStreak++
			if curStreak > b.MaxBadStreak {
				b.MaxBadStreak = curStreak
			}
		} else {
			curStreak = 0
		}
	}
	b.TailBadStreak = curStreak
	if b.Samples > 0 {
		b.MeanDelay = sumD / float64(b.Samples)
		b.MeanLoss = sumL / float64(b.Samples)
		b.MeanJitter = sumJ / float64(b.Samples)
	}
	if occ > 0 && b.BadN >= occ {
		// 持续性抗噪：窗口内至少有 3 个采样点且最新采样已回归正常（TailBadStreak == 0），
		// 说明只是先前瞬时抖动、此刻已自愈，抑制噪音触发。
		if alertSustainEnabled() && b.Samples >= 3 && b.TailBadStreak == 0 {
			return true, b
		}
		return false, b
	}
	return true, b
}

func windowBreach(target string, rule map[string]string) WindowBreach {
	_, b := evalRuleWindow(target, rule)
	return b
}

// classifyBreach 用窗口内的峰值和观测次数生成原因。均值只在没有任何采样越阈值时作为对照。
func classifyBreach(fromIP, toIP string, rule map[string]string, b WindowBreach) (alertType, reason, tag string) {
	thdDelay, _ := strconv.ParseFloat(rule["Thdavgdelay"], 64)
	thdLoss, _ := strconv.ParseFloat(rule["Thdloss"], 64)
	thdJitter := 0.0
	hasJitter := strings.TrimSpace(rule["Thdjitter"]) != ""
	if hasJitter {
		thdJitter, _ = strconv.ParseFloat(rule["Thdjitter"], 64)
	}
	var kinds, parts []string
	if b.DelayN > 0 {
		kinds = append(kinds, "delay")
		parts = append(parts, hitText("延迟", "ms", b.DelayMax, rule["Thdavgdelay"], b.DelayN))
	} else if thdDelay > 0 && b.MeanDelay >= thdDelay {
		kinds = append(kinds, "delay")
		parts = append(parts, hitText("延迟", "ms", b.MeanDelay, rule["Thdavgdelay"], 0))
	}
	if b.LossN > 0 {
		kinds = append(kinds, "loss")
		parts = append(parts, hitText("丢包", "%", b.LossMax, rule["Thdloss"], b.LossN))
	} else if thdLoss > 0 && b.MeanLoss >= thdLoss {
		kinds = append(kinds, "loss")
		parts = append(parts, hitText("丢包", "%", b.MeanLoss, rule["Thdloss"], 0))
	}
	if b.JitterN > 0 {
		kinds = append(kinds, "jitter")
		parts = append(parts, hitText("抖动", "ms", b.JitterMax, rule["Thdjitter"], b.JitterN))
	} else if hasJitter && b.MeanJitter >= thdJitter {
		kinds = append(kinds, "jitter")
		parts = append(parts, hitText("抖动", "ms", b.MeanJitter, rule["Thdjitter"], 0))
	}
	if len(kinds) == 0 {
		kinds = append(kinds, "quality")
		parts = append(parts, "窗口均值 延迟 "+formatMetric(b.MeanDelay)+"ms / 丢包 "+formatMetric(b.MeanLoss)+"% / 抖动 "+formatMetric(b.MeanJitter)+"ms，低于对应阈值")
	}
	alertType = strings.Join(kinds, "+")
	win := rule["Thdchecksec"]
	occ := rule["Thdoccnum"]
	reason = strings.Join(parts, "；")
	if win != "" && occ != "" {
		reason += "（窗口 " + win + "s / 规则 " + occ + " 次）"
	}
	tag = strings.ToUpper(kinds[0]) + ":" + fromIP + "→" + toIP
	return alertType, reason, tag
}

func hitText(name, unit string, value float64, th string, n int) string {
	s := name + " " + formatMetric(value) + unit + " ≥ " + th + unit
	if n > 0 {
		s += "（观测 " + strconv.Itoa(n) + " 次）"
	}
	return s
}

func breachFromHealth(h AlertLinkHealth) WindowBreach {
	return WindowBreach{
		DelayMax: h.PeakDelay, LossMax: h.PeakLoss, JitterMax: h.PeakJitter,
		DelayN: h.DelayHits, LossN: h.LossHits, JitterN: h.JitterHits,
		MeanDelay: h.AvgDelay, MeanLoss: h.Loss, MeanJitter: h.Jitter,
		Samples: h.DelayHits + h.LossHits + h.JitterHits,
	}
}

func formatMetric(v float64) string {
	if v >= 100 || v == float64(int64(v)) {
		return strconv.FormatFloat(v, 'f', 0, 64)
	}
	return strconv.FormatFloat(v, 'f', 1, 64)
}

// AlertTypeLabel 告警类型中文展示
func AlertTypeLabel(alertType string) string {
	if alertType == "" {
		return "未知"
	}
	parts := strings.Split(alertType, "+")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		switch p {
		case "delay":
			out = append(out, "延迟")
		case "loss":
			out = append(out, "丢包")
		case "jitter":
			out = append(out, "抖动")
		case "quality":
			out = append(out, "质量异常")
		default:
			out = append(out, p)
		}
	}
	return strings.Join(out, "+")
}

// FillAlertClassification 用本机 pinglog 近窗均值填充告警类型/原因/Tag
func FillAlertClassification(l *g.AlertLog, rule map[string]string) {
	rule = resolveRule(rule, l.Targetip) // 分类文案与实时判定口径一致(相对基线阈值生效时也对齐)
	mins := 15
	if sec, err := strconv.Atoi(rule["Thdchecksec"]); err == nil && sec > 0 {
		mins = (sec + 59) / 60
		if mins < 1 {
			mins = 1
		}
	}
	b := windowBreach(l.Targetip, rule)
	if b.Samples == 0 {
		avg, loss, jitter, ok := recentStat(l.Targetip, mins)
		if !ok {
			avg, loss, jitter, _ = recentStat(l.Targetip, 15)
		}
		b.MeanDelay, b.MeanLoss, b.MeanJitter = avg, loss, jitter
		b.DelayMax, b.LossMax, b.JitterMax = avg, loss, jitter
	}
	l.AvgDelay, l.Loss, l.Jitter = b.MeanDelay, b.MeanLoss, b.MeanJitter
	from := l.Fromip
	if from == "" {
		from = g.SelfCfg.Addr
	}
	l.AlertType, l.Reason, l.Tag = classifyBreach(from, l.Targetip, rule, b)
}

// ruleThresholdClause 构建阈值过滤 SQL 条件：仅纳入 >0 的阈值，避免某项设为 0 时出现 0>=0 永久误报。
func ruleThresholdClause(v map[string]string) (string, []interface{}) {
	var conds []string
	var args []interface{}
	if d, err := strconv.ParseFloat(strings.TrimSpace(v["Thdavgdelay"]), 64); err == nil && d > 0 {
		conds = append(conds, "cast(avgdelay as double) >= ?")
		args = append(args, d)
	}
	if l, err := strconv.ParseFloat(strings.TrimSpace(v["Thdloss"]), 64); err == nil && l > 0 {
		conds = append(conds, "cast(losspk as double) >= ?")
		args = append(args, l)
	}
	if j, err := strconv.ParseFloat(strings.TrimSpace(v["Thdjitter"]), 64); err == nil && j > 0 {
		conds = append(conds, "cast(ifnull(jitter,0) as double) >= ?")
		args = append(args, j)
	}
	if len(conds) == 0 {
		return "0=1", nil
	}
	return "(" + strings.Join(conds, " OR ") + ")", args
}

func checkAlertStatusSince(v map[string]string, timeStartStr, timeEndStr string) bool {
	clause, targs := ruleThresholdClause(v)
	if clause == "0=1" {
		return true
	}
	var querysql string
	var args []interface{}
	if timeEndStr != "" {
		querysql = "SELECT count(1) cnt FROM pinglog WHERE logtime >= ? AND logtime <= ? AND target = ? AND " + clause
		args = append([]interface{}{timeStartStr, timeEndStr, v["Addr"]}, targs...)
	} else {
		querysql = "SELECT count(1) cnt FROM pinglog WHERE logtime >= ? AND target = ? AND " + clause
		args = append([]interface{}{timeStartStr, v["Addr"]}, targs...)
	}
	rows, err := g.Db.Query(querysql, args...)
	if err != nil {
		// 数据库出错 = 状态未知, 不等于链路故障; 返回 false 会在全网刷出告警风暴(还会逐个跑 MTR)
		seelog.Error("[func:checkAlertStatusSince] Query Error ", err)
		return true
	}
	defer rows.Close()
	seelog.Debug("[func:checkAlertStatusSince] ", querysql)
	for rows.Next() {
		var cnt int
		if err := rows.Scan(&cnt); err != nil {
			seelog.Error("[func:checkAlertStatusSince]", err)
			return true
		}
		Thdoccnum, _ := strconv.Atoi(v["Thdoccnum"])
		// 异常采样点数"达到"触发次数即告警(与界面文案一致)
		if Thdoccnum > 0 && cnt >= Thdoccnum {
			return false
		}
		return true
	}
	return true
}

func CheckAlertStatus(v map[string]string) bool {
	v = resolveRule(v, v["Addr"])
	Thdchecksec, _ := strconv.Atoi(v["Thdchecksec"])
	if Thdchecksec <= 0 {
		Thdchecksec = 60 // 窗口缺失/非法时退回 60s, 避免 0 窗口永远判为健康
	}
	timeStartStr := time.Unix((time.Now().Unix() - int64(Thdchecksec)), 0).Format("2006-01-02 15:04:05")
	return checkAlertStatusSince(v, timeStartStr, "")
}

// CheckAlertStatusInRange 按自定义时间范围判定链路是否告警(用于拓扑历史视图)
// CheckAlertStatusInRange 历史区间判定: 区间内任意一段「检测窗口」长度的时间里异常采样点达到触发次数
// 才算告警过, 与实时告警的判定口径一致(而不是把整个区间的异常点加在一起)。
func CheckAlertStatusInRange(v map[string]string, startStr, endStr string) bool {
	r := AlertRangeEvents(v, startStr, endStr, 0)
	return !r.Alerted
}

// BadSample 一个超过阈值的采样点
type BadSample struct {
	Time   string  `json:"time"`
	Delay  float64 `json:"delay"`
	Loss   float64 `json:"loss"`
	Jitter float64 `json:"jitter"`
}

// AlertRange 历史区间内的告警判定结果
type AlertRange struct {
	Alerted   bool        `json:"alerted"`   // 区间内是否有窗口达到触发条件
	Bad       int         `json:"bad"`       // 区间内异常采样点总数
	FirstHit  string      `json:"first_hit"` // 第一次达到触发条件的时刻
	LastHit   string      `json:"last_hit"`  // 最后一次达到触发条件的时刻
	Events    []BadSample `json:"events"`    // 最近的异常采样点(最多 keep 个)
	Truncated bool        `json:"truncated"` // 异常点超过 keep 个, 只返回了最近的
}

// AlertRangeEvents 扫描区间内的异常采样点, 用滑动窗口判断是否达到触发条件; keep>0 时保留最近 keep 个异常点
func AlertRangeEvents(v map[string]string, startStr, endStr string, keep int) AlertRange {
	v = resolveRule(v, v["Addr"])
	out := AlertRange{Events: []BadSample{}}
	sec, _ := strconv.Atoi(v["Thdchecksec"])
	if sec <= 0 {
		sec = 60 // 窗口缺失/非法时退回 60s, 保持与实时判定一致, 避免 0 窗口把每个异常点都算触发
	}
	occ, _ := strconv.Atoi(v["Thdoccnum"])
	if occ < 1 {
		occ = 1
	}
	clause, targs := ruleThresholdClause(v)
	if clause == "0=1" {
		return out
	}
	q := `SELECT logtime, ifnull(avgdelay,0), ifnull(losspk,0), ifnull(jitter,0) FROM pinglog
		WHERE target = ? AND logtime >= ? AND logtime <= ? AND ` + clause + ` ORDER BY logtime`
	args := append([]interface{}{v["Addr"], startStr, endStr}, targs...)
	rows, err := g.Db.Query(q, args...)
	if err != nil {
		seelog.Error("[func:AlertRangeEvents] ", err)
		return out
	}
	defer rows.Close()
	window := []int64{} // 当前窗口内异常点的时间
	for rows.Next() {
		var b BadSample
		if rows.Scan(&b.Time, &b.Delay, &b.Loss, &b.Jitter) != nil {
			continue
		}
		t, err := g.ParseProbeTime(b.Time)
		if err != nil {
			continue
		}
		out.Bad++
		ts := t.Unix()
		window = append(window, ts)
		for len(window) > 0 && ts-window[0] >= int64(sec) {
			window = window[1:]
		}
		if len(window) >= occ {
			out.Alerted = true
			if out.FirstHit == "" {
				out.FirstHit = b.Time
			}
			out.LastHit = b.Time
		}
		if keep > 0 {
			out.Events = append(out.Events, b)
			if len(out.Events) > keep {
				out.Events = out.Events[1:]
				out.Truncated = true
			}
		}
	}
	return out
}

func AlertStorage(t g.AlertLog) {
	seelog.Info("[func:AlertStorage] ", "(", t.Logtime, ")Starting AlertStorage ", t.Targetname, " type=", t.AlertType, " tag=", t.Tag)
	sql := "INSERT INTO alertlog (logtime, targetip, targetname, tracert, alerttype, reason, tag, avgdelay, loss, jitter) values(?,?,?,?,?,?,?,?,?,?)"
	g.DLock.Lock()
	_, err := g.Db.Exec(sql, t.Logtime, t.Targetip, t.Targetname, t.Tracert, t.AlertType, t.Reason, t.Tag, t.AvgDelay, t.Loss, t.Jitter)
	if err != nil {
		seelog.Error("[func:AlertStorage] Sql Error ", err)
	}
	g.DLock.Unlock()
	seelog.Info("[func:AlertStorage] ", "(", t.Logtime, ") AlertStorage on ", t.Targetname, " finish!")
}

// sanitizeMailHeader 剔除回车换行，防止 SMTP 头部注入
func sanitizeMailHeader(s string) string {
	s = strings.ReplaceAll(s, "\r", "")
	s = strings.ReplaceAll(s, "\n", " ")
	return strings.TrimSpace(s)
}

// mailLoginAndFrom 分开 SMTP 登录账号和信头发件人。登录留空时用发件人登录，发件人留空时用登录账号。
func mailLoginAndFrom(login, from string) (string, string) {
	login = sanitizeMailHeader(login)
	from = sanitizeMailHeader(from)
	if login == "" {
		login = from
	}
	if from == "" {
		from = login
	}
	return login, from
}

// SendMail 发送邮件。端口465走隐式TLS(QQ/163/企业邮等), 其他端口走明文+STARTTLS。
// user 是 SMTP 登录账号，from 是收件人看到的发件人；两者可以不同。
func SendMail(user, from, pwd, host, to, subject, body string) error {
	user, from = mailLoginAndFrom(user, from)
	to = sanitizeMailHeader(to)
	subject = sanitizeMailHeader(subject)
	if len(strings.Split(host, ":")) == 1 {
		host = host + ":25"
	}
	parts := strings.Split(host, ":")
	hostOnly, port := parts[0], parts[1]
	auth := smtp.PlainAuth("", user, pwd, hostOnly)
	contentType := "Content-Type: text/html; charset=UTF-8"
	msg := []byte("To: " + to + "\r\nFrom: " + from + "\r\nSubject: " + subject + "\r\nMIME-Version: 1.0\r\n" + contentType + "\r\n\r\n" + body)
	var sendTo []string
	for _, t := range strings.Split(to, ";") {
		if t = strings.TrimSpace(t); t != "" {
			sendTo = append(sendTo, t)
		}
	}
	if port != "465" {
		return smtp.SendMail(host, auth, from, sendTo, msg)
	}
	// 隐式 TLS (SMTPS)
	conn, err := tls.Dial("tcp", host, &tls.Config{ServerName: hostOnly})
	if err != nil {
		return err
	}
	c, err := smtp.NewClient(conn, hostOnly)
	if err != nil {
		conn.Close()
		return err
	}
	defer c.Close()
	if err = c.Auth(auth); err != nil {
		return err
	}
	if err = c.Mail(from); err != nil {
		return err
	}
	for _, t := range sendTo {
		if t = strings.TrimSpace(t); t == "" {
			continue
		} else if err = c.Rcpt(t); err != nil {
			return err
		}
	}
	wc, err := c.Data()
	if err != nil {
		return err
	}
	if _, err = wc.Write(msg); err != nil {
		wc.Close()
		return err
	}
	if err = wc.Close(); err != nil {
		return err
	}
	return c.Quit()
}

// mtrJSON 对目标做一次 MTR, 返回 JSON 文本(出错时返回错误信息)
func mtrJSON(addr string) string {
	hops, err := nettools.RunMtr(addr, time.Second, 64, 6)
	if err != nil {
		seelog.Error("[func:StartAlert] Traceroute error ", err)
		return err.Error()
	}
	j, err := json.Marshal(hops)
	if err != nil {
		return err.Error()
	}
	return string(j)
}
