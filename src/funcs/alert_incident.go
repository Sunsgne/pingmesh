package funcs

import (
	"encoding/json"
	"errors"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/cihub/seelog"
	"github.com/zenlenet/pingmesh/src/g"
)

// alertEvent 一次告警通知对应的事件。告警和恢复按事件一一对应：
// 发过告警的事件，等它包含的链路全部恢复后只发一条恢复；没发过告警的链路恢复时不发通知。
type alertEvent struct {
	ID         string            `json:"id"`
	Kind       string            `json:"kind,omitempty"`     // ""=链路故障, "probe"=探针离线
	Severity   string            `json:"severity,omitempty"` // "critical"(P1) | "warning"(P2)
	Opened     time.Time         `json:"opened"`
	Headline   string            `json:"headline"`
	Judgment   string            `json:"judgment"`
	Lines      []string          `json:"lines"`
	Suspects   []MatrixSuspect   `json:"suspects,omitempty"`
	RootNodes  []string          `json:"root_nodes,omitempty"`
	Members    map[string]string `json:"members"` // key=from|to 或 PROBE|addr, value=展示名
	Resolved   map[string]bool   `json:"resolved"`
	LastNotify time.Time         `json:"lastnotify"`
	AckedUntil time.Time         `json:"ackeduntil"`
	AckBy      string            `json:"ackby,omitempty"`
	AckReason  string            `json:"ackreason,omitempty"`
	AckTime    string            `json:"acktime,omitempty"`
}

const (
	// eventMergeWindow 跨探测周期的同点对反向归并窗口：避免错峰导致 A→B 与 B→A 隔 10s 拆成两条事件连发两次 @all
	eventMergeWindow = 60 * time.Second
	// rootMergeWindow 同一根因节点故障扩散的归并窗口：避免同一节点波动时每 10 秒新开事件疯狂刷屏
	rootMergeWindow = 3 * time.Minute
	probeKeyPrefix  = "PROBE|"
)

var (
	eventMu       sync.Mutex
	openEvents    = map[string]*alertEvent{}
	eventOfLink   = map[string]string{}
	eventsReady   bool
	alertStateRev int64
)

// AlertStateRev 返回当前主节点告警状态版本(事件变更、确认、全局屏蔽变更都会递增)，供备机增量同步。
func AlertStateRev() int64 {
	return atomic.LoadInt64(&alertStateRev)
}

func bumpAlertStateRev() {
	atomic.AddInt64(&alertStateRev, 1)
}

// loadOpenEvents 主节点重启后接上未恢复的事件，避免这些事件只有告警没有恢复。
func loadOpenEvents() {
	eventMu.Lock()
	defer eventMu.Unlock()
	if eventsReady || g.Db == nil {
		return
	}
	eventsReady = true
	reloadOpenEventsLocked()
}

func reloadOpenEventsLocked() {
	if g.Db == nil {
		return
	}
	rows, err := g.Db.Query(`SELECT state FROM alert_event WHERE closed = ''`)
	if err != nil {
		seelog.Error("[func:loadOpenEvents] ", err)
		return
	}
	defer rows.Close()
	openEvents = map[string]*alertEvent{}
	eventOfLink = map[string]string{}
	for rows.Next() {
		var s string
		if rows.Scan(&s) != nil {
			continue
		}
		ev := &alertEvent{}
		if json.Unmarshal([]byte(s), ev) != nil || ev.ID == "" {
			continue
		}
		if ev.Resolved == nil {
			ev.Resolved = map[string]bool{}
		}
		openEvents[ev.ID] = ev
		for k := range ev.Members {
			if ev.Resolved[k] {
				continue
			}
			eventOfLink[k] = ev.ID
			if !strings.HasPrefix(k, probeKeyPrefix) {
				masterSetStatus(k, false)
				incidentSetBadSinceIfZero(k, ev.Opened)
			}
		}
		seelog.Info("[func:loadOpenEvents] resumed event ", ev.ID, " ", ev.Headline)
	}
}

func saveEvent(ev *alertEvent, closed bool) {
	bumpAlertStateRev()
	if g.Db == nil {
		return
	}
	b, _ := json.Marshal(ev)
	c := ""
	if closed {
		c = time.Now().Format("2006-01-02 15:04:05")
	}
	g.DLock.Lock()
	_, err := g.Db.Exec(`INSERT INTO alert_event(id, opened, closed, state) VALUES (?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET closed = excluded.closed, state = excluded.state`,
		ev.ID, ev.Opened.Format("2006-01-02 15:04:05"), c, string(b))
	g.DLock.Unlock()
	if err != nil {
		seelog.Error("[func:saveEvent] ", err)
	}
}

func newEventID(now time.Time) string {
	id := now.Format("0102-150405")
	if _, dup := openEvents[id]; !dup {
		return id
	}
	for i := 2; ; i++ {
		alt := id + "-" + strconv.Itoa(i)
		if _, dup := openEvents[alt]; !dup {
			return alt
		}
	}
}

// eventOf 返回链路当前所属的未恢复事件。
func eventOf(key string) string {
	eventMu.Lock()
	defer eventMu.Unlock()
	return eventOfLink[key]
}

// OpenEventCount 返回当前未恢复告警事件数量(供自观测 /metrics 使用)。
func OpenEventCount() int {
	eventMu.Lock()
	defer eventMu.Unlock()
	return len(openEvents)
}

// AckEventByID 在主节点按事件编号确认告警：24 小时内暂停该事件的持续提醒，记录确认人与说明。
func AckEventByID(id, by, reason string) error {
	loadOpenEvents()
	id = strings.TrimPrefix(strings.TrimSpace(id), "#")
	if id == "" {
		return errors.New("缺少事件编号")
	}
	now := time.Now()
	eventMu.Lock()
	ev := openEvents[id]
	if ev != nil {
		ev.AckedUntil = now.Add(24 * time.Hour)
		ev.AckBy = by
		ev.AckReason = reason
		ev.AckTime = now.Format("2006-01-02 15:04:05")
		saveEvent(ev, false)
		eventMu.Unlock()
		return nil
	}
	eventMu.Unlock()

	// 若事件已恢复(不在 openEvents 内存里)，仍在数据库里记下确认原因，便于追溯
	if g.Db == nil {
		return errors.New("未找到该事件")
	}
	var state, closed string
	err := g.Db.QueryRow(`SELECT state, closed FROM alert_event WHERE id = ?`, id).Scan(&state, &closed)
	if err != nil {
		return errors.New("未找到事件 #" + id)
	}
	ev = &alertEvent{}
	if json.Unmarshal([]byte(state), ev) != nil {
		return errors.New("事件数据解析失败")
	}
	ev.AckedUntil = now.Add(24 * time.Hour)
	ev.AckBy = by
	ev.AckReason = reason
	ev.AckTime = now.Format("2006-01-02 15:04:05")
	b, _ := json.Marshal(ev)
	g.DLock.Lock()
	_, err = g.Db.Exec(`UPDATE alert_event SET state = ? WHERE id = ?`, string(b), id)
	g.DLock.Unlock()
	if err == nil {
		bumpAlertStateRev()
	}
	return err
}

// AckEventsForLink 精确确认含 from|target 的活跃事件（链路明细确认时同步调用主节点）。
func AckEventsForLink(from, target, by, reason string) int {
	loadOpenEvents()
	key := masterIncidentKey(from, target)
	now := time.Now()
	n := 0
	eventMu.Lock()
	defer eventMu.Unlock()
	for _, ev := range openEvents {
		matched := false
		if from != "" && target != "" {
			_, matched = ev.Members[key]
		} else if target != "" {
			for k := range ev.Members {
				if strings.HasSuffix(k, "|"+target) {
					matched = true
					break
				}
			}
		}
		if matched {
			ev.AckedUntil = now.Add(24 * time.Hour)
			if by != "" {
				ev.AckBy = by
			}
			if reason != "" {
				ev.AckReason = reason
			}
			ev.AckTime = now.Format("2006-01-02 15:04:05")
			saveEvent(ev, false)
			n++
		}
	}
	return n
}

// ackEventsForTarget 兼容旧调用：确认含这个目标的事件。
func ackEventsForTarget(target string) {
	AckEventsForLink("", target, "", "")
}

/* ---------- 全局屏蔽（主节点权威存储，备机容灾同步） ---------- */

// GlobalMuteRow 全局屏蔽记录
type GlobalMuteRow struct {
	Target     string `json:"target"`
	Targetname string `json:"targetname"`
	Reason     string `json:"reason"`
	Muteduntil string `json:"muteduntil"`
	Createdby  string `json:"createdby"`
	CreatedAt  string `json:"created_at,omitempty"`
}

// IsGlobalMuted 检查某链路(from -> target)是否命中主节点全局屏蔽（支持整目标或精确 from|target）
func IsGlobalMuted(from, target string) bool {
	if g.Db == nil || target == "" {
		return false
	}
	now := time.Now().Format("2006-01-02 15:04:05")
	var cnt int
	g.Db.QueryRow(
		`SELECT count(1) FROM global_mute WHERE muteduntil > ? AND (target = ? OR target = ?)`,
		now, target, masterIncidentKey(from, target),
	).Scan(&cnt)
	return cnt > 0
}

// AddGlobalMute 新增或续期一条全局屏蔽（全网所有源节点指向该目标或指定链路均生效）
func AddGlobalMute(target, reason, by string, minutes int) (string, error) {
	target = strings.TrimSpace(target)
	if target == "" || minutes <= 0 {
		return "", errors.New("参数错误: 需要 target 与 minutes(>0)")
	}
	now := time.Now()
	until := now.Add(time.Duration(minutes) * time.Minute).Format("2006-01-02 15:04:05")
	if g.Db == nil {
		return until, nil
	}
	g.DLock.Lock()
	_, err := g.Db.Exec(
		`REPLACE INTO global_mute(target, reason, muteduntil, createdby, created_at) VALUES(?,?,?,?,?)`,
		target, reason, until, by, now.Format("2006-01-02 15:04:05"),
	)
	g.DLock.Unlock()
	if err != nil {
		return "", err
	}
	bumpAlertStateRev()
	return until, nil
}

// DelGlobalMute 解除一条全局屏蔽
func DelGlobalMute(target string) error {
	if g.Db == nil {
		return nil
	}
	g.DLock.Lock()
	_, err := g.Db.Exec(`DELETE FROM global_mute WHERE target = ?`, strings.TrimSpace(target))
	g.DLock.Unlock()
	if err == nil {
		bumpAlertStateRev()
	}
	return err
}

// ListGlobalMutes 列出当前生效的全局屏蔽
func ListGlobalMutes() []GlobalMuteRow {
	out := []GlobalMuteRow{}
	if g.Db == nil {
		return out
	}
	now := time.Now().Format("2006-01-02 15:04:05")
	rows, err := g.Db.Query(`SELECT target, ifnull(reason,''), muteduntil, ifnull(createdby,''), ifnull(created_at,'') FROM global_mute WHERE muteduntil > ? ORDER BY muteduntil DESC`, now)
	if err != nil {
		return out
	}
	defer rows.Close()
	netMap := g.SnapshotNetwork()
	label := func(t string) string {
		if strings.Contains(t, "|") {
			ps := strings.SplitN(t, "|", 2)
			a, b := ps[0], ps[1]
			if n, ok := netMap[a]; ok && n.Name != "" {
				a = n.Name
			}
			if n, ok := netMap[b]; ok && n.Name != "" {
				b = n.Name
			}
			return a + " → " + b
		}
		if n, ok := netMap[t]; ok && n.Name != "" {
			return n.Name
		}
		return t
	}
	for rows.Next() {
		var m GlobalMuteRow
		if rows.Scan(&m.Target, &m.Reason, &m.Muteduntil, &m.Createdby, &m.CreatedAt) == nil {
			m.Targetname = label(m.Target)
			out = append(out, m)
		}
	}
	return out
}

/* ---------- 主备容灾同步：alert_event + global_mute ---------- */

type syncEventRow struct {
	ID     string `json:"id"`
	Opened string `json:"opened"`
	Closed string `json:"closed"`
	State  string `json:"state"`
}

// AlertStatePayload 主节点导出给备机的告警状态快照
type AlertStatePayload struct {
	Rev    int64           `json:"rev"`
	Events []syncEventRow  `json:"events"`
	Mutes  []GlobalMuteRow `json:"mutes"`
}

// ExportAlertState 导出最近 7 天的事件（含全部未恢复事件）与当前生效全局屏蔽，供备机同步
func ExportAlertState() AlertStatePayload {
	loadOpenEvents()
	p := AlertStatePayload{
		Rev:    AlertStateRev(),
		Events: []syncEventRow{},
		Mutes:  ListGlobalMutes(),
	}
	if g.Db == nil {
		return p
	}
	cut := time.Now().AddDate(0, 0, -7).Format("2006-01-02 15:04:05")
	rows, err := g.Db.Query(`SELECT id, opened, closed, state FROM alert_event WHERE closed = '' OR opened >= ? ORDER BY opened DESC LIMIT 500`, cut)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var r syncEventRow
			if rows.Scan(&r.ID, &r.Opened, &r.Closed, &r.State) == nil {
				p.Events = append(p.Events, r)
			}
		}
	}
	return p
}

// ApplyAlertState 备机采纳主节点同步来的告警事件与全局屏蔽，并刷新内存 openEvents，确保切主零断层
func ApplyAlertState(p AlertStatePayload) error {
	if g.Db == nil {
		return nil
	}
	now := time.Now().Format("2006-01-02 15:04:05")
	g.DLock.Lock()
	tx, err := g.Db.Begin()
	if err != nil {
		g.DLock.Unlock()
		return err
	}
	// 更新/写入主节点同步来的事件，同时关闭本地遗留的、主节点已不再活跃的 open 事件
	remoteOpen := map[string]bool{}
	for _, r := range p.Events {
		if r.ID == "" {
			continue
		}
		if r.Closed == "" {
			remoteOpen[r.ID] = true
		}
		if _, err = tx.Exec(`INSERT INTO alert_event(id, opened, closed, state) VALUES (?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET opened = excluded.opened, closed = excluded.closed, state = excluded.state`,
			r.ID, r.Opened, r.Closed, r.State); err != nil {
			tx.Rollback()
			g.DLock.Unlock()
			return err
		}
	}
	// 把本地仍是 open 但主节点同步快照中已不在 open 集合里的旧事件标记关闭，避免切主后误报陈旧恢复
	rows, err := tx.Query(`SELECT id FROM alert_event WHERE closed = ''`)
	if err == nil {
		var stale []string
		for rows.Next() {
			var id string
			if rows.Scan(&id) == nil && !remoteOpen[id] {
				stale = append(stale, id)
			}
		}
		rows.Close()
		for _, id := range stale {
			tx.Exec(`UPDATE alert_event SET closed = ? WHERE id = ?`, now, id)
		}
	}
	// 全局屏蔽以主节点为准整体替换
	if _, err = tx.Exec(`DELETE FROM global_mute`); err != nil {
		tx.Rollback()
		g.DLock.Unlock()
		return err
	}
	for _, m := range p.Mutes {
		if m.Target == "" || m.Muteduntil <= now {
			continue
		}
		if _, err = tx.Exec(`INSERT INTO global_mute(target, reason, muteduntil, createdby, created_at) VALUES(?,?,?,?,?)`,
			m.Target, m.Reason, m.Muteduntil, m.Createdby, m.CreatedAt); err != nil {
			tx.Rollback()
			g.DLock.Unlock()
			return err
		}
	}
	err = tx.Commit()
	g.DLock.Unlock()
	if err != nil {
		return err
	}
	if p.Rev > AlertStateRev() {
		atomic.StoreInt64(&alertStateRev, p.Rev)
	}
	eventMu.Lock()
	eventsReady = true
	reloadOpenEventsLocked()
	eventMu.Unlock()
	return nil
}

/* ---------- 巡检事件结算（含 45s 跨周期同点对归并 + 探针离线事件） ---------- */

// probeDownNotice 探针节点失联通知项
type probeDownNotice struct {
	Addr   string
	Name   string
	Reason string
}

// sweepDelta 一轮巡检里状态真正变化的链路与探针。
type sweepDelta struct {
	newBad      []pendingNotify   // 本轮新故障且未屏蔽，要开新事件(或归并到刚开的同点对事件)
	recovered   []string          // 本轮确认恢复的链路(含 PROBE|<addr>)
	newProbeBad []probeDownNotice // 本轮确认失联的探针节点
	present     map[string]bool   // 配置里仍存在的链路与探针；探测源暂时不可达的链路也算在内，不会被当成已恢复
	reachable   map[string]bool   // 本轮能拿到快照的探测源
	cells       []meshCell        // 整张矩阵，用于定位
	now         time.Time
	remind      time.Duration
}

// unorderedPairKey 返回有向链路 key=from|to 的无序点对键，用于识别 A→B 与 B→A 属于同一故障点对
func unorderedPairKey(k string) string {
	ps := strings.SplitN(k, "|", 2)
	if len(ps) != 2 {
		return k
	}
	if ps[0] < ps[1] {
		return ps[0] + "|" + ps[1]
	}
	return ps[1] + "|" + ps[0]
}

// findMergeTarget 查找是否存在可归并的活跃事件：
// 1. 60s 内与本批新故障共享同一无序点对 (A→B / B→A)；
// 2. 3 分钟内活跃且与本批定位出的根因节点 (RootNodes) 有交集，或本批新链路直接命中已有事件的根因节点。
func findMergeTarget(now time.Time, keys []string, newRoots []string) *alertEvent {
	pairs := map[string]bool{}
	endpoints := map[string]bool{}
	for _, k := range keys {
		pairs[unorderedPairKey(k)] = true
		if ps := strings.SplitN(k, "|", 2); len(ps) == 2 {
			endpoints[ps[0]] = true
			endpoints[ps[1]] = true
		}
	}
	rootSet := map[string]bool{}
	for _, r := range newRoots {
		if r != "" {
			rootSet[r] = true
		}
	}

	var match *alertEvent
	for _, ev := range openEvents {
		if ev.Kind == "probe" {
			continue
		}
		age := now.Sub(ev.Opened)
		if age < 0 {
			continue
		}
		matched := false
		// 规则 1: 60s 内同点对反向归并
		if age <= eventMergeWindow {
			for mk := range ev.Members {
				if pairs[unorderedPairKey(mk)] {
					matched = true
					break
				}
			}
		}
		// 规则 2: 3 分钟内同根因节点扩散归并（防止同一节点震荡时每 10s 裂变成新事件刷屏）
		if !matched && age <= rootMergeWindow {
			for _, er := range ev.RootNodes {
				if rootSet[er] || endpoints[er] {
					matched = true
					break
				}
			}
			// 若已有事件尚无 RootNodes（如刚起于第 1 条单向链路），而本轮同源扩散已明确收敛到某一根因节点
			if !matched && len(rootSet) > 0 {
				for mk := range ev.Members {
					if ps := strings.SplitN(mk, "|", 2); len(ps) == 2 {
						if rootSet[ps[0]] || rootSet[ps[1]] {
							matched = true
							break
						}
					}
				}
			}
		}
		if matched && (match == nil || ev.Opened.After(match.Opened)) {
			match = ev
		}
	}
	return match
}

// classifyEventSeverity 按影响面与劣化程度对事件分级:
//   - "critical" (P1): 探针离线、节点/出入向批量故障、多条链路(>=2)、或单链路丢包>=5% / 延迟超阈值 1.8x
//   - "warning"  (P2): 单链路轻度丢包(<5%)或轻度越阈抖动，发卡片但默认不 @all
func classifyEventSeverity(kind string, memberCount int, suspects []MatrixSuspect, items []pendingNotify, cells []meshCell) string {
	if kind == "probe" || memberCount >= 2 {
		return "critical"
	}
	for _, s := range suspects {
		if s.Kind == "node_both" || s.Kind == "node_out" || s.Kind == "node_in" {
			return "critical"
		}
	}
	cellMap := map[string]meshCell{}
	for _, c := range cells {
		cellMap[masterIncidentKey(c.FromIP, c.ToIP)] = c
	}
	for _, it := range items {
		loss := it.log.Loss
		delay := it.log.AvgDelay
		if c, ok := cellMap[masterIncidentKey(it.log.Fromip, it.log.Targetip)]; ok {
			if c.Loss > loss {
				loss = c.Loss
			}
			if c.Delay > delay {
				delay = c.Delay
			}
		}
		if loss >= 5.0 {
			return "critical"
		}
		if it.rule != nil {
			if thdD, err := strconv.ParseFloat(it.rule["Thdavgdelay"], 64); err == nil && thdD > 0 && delay >= thdD*1.8 {
				return "critical"
			}
		}
	}
	return "warning"
}

// settleEvents 先结算恢复，再开新事件（或归并到 45s 内的同点对事件），再处理探针离线，最后发提醒。
// 每个事件只发一次告警、一次恢复。
func settleEvents(d sweepDelta) {
	eventMu.Lock()
	var toSend []alertMsg
	for _, k := range d.recovered {
		if id := eventOfLink[k]; id != "" {
			if ev := openEvents[id]; ev != nil {
				ev.Resolved[k] = true
			}
			delete(eventOfLink, k)
		}
	}
	for id, ev := range openEvents {
		for k := range ev.Members {
			if ev.Resolved[k] {
				continue
			}
			if !d.present[k] {
				ev.Resolved[k] = true
				delete(eventOfLink, k)
			}
		}
		if len(ev.Resolved) < len(ev.Members) {
			continue
		}
		toSend = append(toSend, eventRecoveryMsg(ev, d.now))
		saveEvent(ev, true)
		delete(openEvents, id)
		seelog.Info("[func:settleEvents] event ", id, " recovered")
	}

	if len(d.newBad) > 0 {
		newKeys := make([]string, 0, len(d.newBad))
		newFocus := map[string]bool{}
		for _, it := range d.newBad {
			k := masterIncidentKey(it.log.Fromip, it.log.Targetip)
			newKeys = append(newKeys, k)
			newFocus[k] = true
		}
		prelim := localizeFocus(d.cells, newFocus)
		if merged := findMergeTarget(d.now, newKeys, prelim.RootNodes); merged != nil {
			// 归并入同点对或同根因活跃事件，刷新矩阵定位结论，不重复发 @all 轰炸
			focus := map[string]bool{}
			for k := range merged.Members {
				if !merged.Resolved[k] {
					focus[k] = true
				}
			}
			for _, it := range d.newBad {
				k := masterIncidentKey(it.log.Fromip, it.log.Targetip)
				merged.Members[k] = endLabel(it.log.Fromip, it.log.Fromname) + " → " + endLabel(it.log.Targetip, it.log.Targetname)
				delete(merged.Resolved, k)
				focus[k] = true
				eventOfLink[k] = merged.ID
			}
			view := localizeFocus(d.cells, focus)
			if view.Headline != "" && view.Headline != "无异常点对" {
				merged.Headline = view.Headline
				merged.Judgment = view.Judgment
				merged.Lines = view.Lines
				merged.Suspects = view.Suspects
				merged.RootNodes = view.RootNodes
			}
			// 归并后若影响面扩大（如从单链轻抖升级为双向/节点级/重度丢包），提升严重等级
			if merged.Severity != "critical" {
				if sev := classifyEventSeverity(merged.Kind, len(merged.Members), merged.Suspects, d.newBad, d.cells); sev == "critical" {
					merged.Severity = "critical"
				}
			}
			saveEvent(merged, false)
			seelog.Info("[func:settleEvents] merged ", len(d.newBad), " links into recent event ", merged.ID, ": ", merged.Headline)
		} else {
			ev := &alertEvent{
				ID: newEventID(d.now), Opened: d.now, LastNotify: d.now,
				Members: map[string]string{}, Resolved: map[string]bool{},
			}
			for _, it := range d.newBad {
				k := masterIncidentKey(it.log.Fromip, it.log.Targetip)
				ev.Members[k] = endLabel(it.log.Fromip, it.log.Fromname) + " → " + endLabel(it.log.Targetip, it.log.Targetname)
				eventOfLink[k] = ev.ID
			}
			ev.Headline = prelim.Headline
			ev.Judgment = prelim.Judgment
			ev.Lines = prelim.Lines
			ev.Suspects = prelim.Suspects
			ev.RootNodes = prelim.RootNodes
			ev.Severity = classifyEventSeverity(ev.Kind, len(ev.Members), ev.Suspects, d.newBad, d.cells)
			openEvents[ev.ID] = ev
			saveEvent(ev, false)
			toSend = append(toSend, eventAlertMsg(ev, prelim, d.now))
			seelog.Info("[func:settleEvents] event ", ev.ID, " opened (", ev.Severity, "): ", ev.Headline)
		}
	}

	// 探针节点失联事件（单独成单，避免节点进程挂掉但 ICMP 仍通时完全无告警）
	if len(d.newProbeBad) > 0 {
		ev := &alertEvent{
			ID: newEventID(d.now), Kind: "probe", Severity: "critical", Opened: d.now, LastNotify: d.now,
			Members: map[string]string{}, Resolved: map[string]bool{},
		}
		var names, lines []string
		clockSkewCount := 0
		for _, p := range d.newProbeBad {
			k := probeKeyPrefix + p.Addr
			label := endLabel(p.Addr, p.Name)
			ev.Members[k] = label + " (" + p.Addr + ")"
			eventOfLink[k] = ev.ID
			names = append(names, label)
			if p.Reason != "" {
				lines = append(lines, label+" ("+p.Addr+") "+p.Reason)
				if strings.Contains(p.Reason, "时钟偏差") {
					clockSkewCount++
				}
			} else {
				lines = append(lines, label+" ("+p.Addr+") 连续多次无法拉取探测快照，请检查节点进程或网络连通性")
			}
		}
		sort.Strings(names)
		sort.Strings(lines)
		ev.Headline = "探针离线 " + strings.Join(names, "、")
		if clockSkewCount == len(d.newProbeBad) {
			ev.Judgment = "主节点与探针之间系统时钟偏差超过签名窗口（±300s），请检查双方 NTP 同步或虚拟化宿主机校时。"
		} else {
			ev.Judgment = "主节点连续多轮无法访问该探针的 HTTP 采集接口（可能进程异常、端口阻断、时钟偏差或节点失联）。"
		}
		ev.Lines = lines
		openEvents[ev.ID] = ev
		saveEvent(ev, false)
		toSend = append(toSend, probeDownEventMsg(ev, d.now))
		seelog.Info("[func:settleEvents] probe event ", ev.ID, " opened: ", ev.Headline)
	}

	if d.remind > 0 {
		ids := make([]string, 0, len(openEvents))
		for id := range openEvents {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		for _, id := range ids {
			ev := openEvents[id]
			if d.now.Before(ev.AckedUntil) || d.now.Sub(ev.LastNotify) < d.remind {
				continue
			}
			ev.LastNotify = d.now
			saveEvent(ev, false)
			toSend = append(toSend, eventReminderMsg(ev, d.now))
		}
	}
	eventMu.Unlock()
	for _, m := range toSend {
		sendEventMsg(m)
	}
}

var sendEventMsg = NotifyBuilt

func eventMembersText(ev *alertEvent, onlyOpen bool) []string {
	var out []string
	for k, name := range ev.Members {
		if onlyOpen && ev.Resolved[k] {
			continue
		}
		out = append(out, name)
	}
	sort.Strings(out)
	return out
}

func eventAlertMsg(ev *alertEvent, view digestView, now time.Time) alertMsg {
	title := "🔴 故障点对"
	if strings.HasPrefix(view.Headline, "节点 ") {
		title = "🔴 故障节点"
	} else if ev.Severity == "warning" {
		title = "🟠 链轻度波动"
	}
	fields := [][2]string{
		{"事件", "#" + ev.ID},
		{"故障点对", view.Headline},
		{"对照", view.Judgment},
		{"实测", strings.Join(view.Lines, "\n")},
		{"链路数", strconv.Itoa(len(ev.Members))},
		{"开始", now.Format("2006-01-02 15:04:05")},
	}
	m := eventMsg("digest", title, view.Headline, fields, false)
	m.Severity = ev.Severity
	return m
}

func probeDownEventMsg(ev *alertEvent, now time.Time) alertMsg {
	fields := [][2]string{
		{"事件", "#" + ev.ID},
		{"失联探针", ev.Headline},
		{"原因", ev.Judgment},
		{"明细", strings.Join(ev.Lines, "\n")},
		{"开始", now.Format("2006-01-02 15:04:05")},
	}
	m := eventMsg("digest", "🔴 探针离线", ev.Headline, fields, false)
	m.Severity = "critical"
	return m
}

func eventRecoveryMsg(ev *alertEvent, now time.Time) alertMsg {
	label := "恢复链路"
	if ev.Kind == "probe" {
		label = "恢复探针"
	}
	fields := [][2]string{
		{"事件", "#" + ev.ID},
		{"故障点对", ev.Headline},
		{label, strconv.Itoa(len(ev.Resolved)) + " / " + strconv.Itoa(len(ev.Members))},
		{"持续", fmtDur(now.Sub(ev.Opened))},
		{"开始", ev.Opened.Format("2006-01-02 15:04:05")},
		{"恢复", now.Format("2006-01-02 15:04:05")},
	}
	return eventMsg("digest_recovery", "✅ 已恢复", ev.Headline, fields, true)
}

func eventReminderMsg(ev *alertEvent, now time.Time) alertMsg {
	open := eventMembersText(ev, true)
	label := "未恢复链路"
	if ev.Kind == "probe" {
		label = "仍离线探针"
	}
	fields := [][2]string{
		{"事件", "#" + ev.ID},
		{"故障点对", ev.Headline},
		{label, strconv.Itoa(len(open)) + " / " + strconv.Itoa(len(ev.Members)) + "\n" + strings.Join(open, "\n")},
		{"持续", fmtDur(now.Sub(ev.Opened))},
		{"开始", ev.Opened.Format("2006-01-02 15:04:05")},
	}
	m := eventMsg("digest_reminder", "⏰ 仍未恢复", ev.Headline, fields, false)
	m.Severity = ev.Severity
	return m
}

func eventMsg(kind, title, link string, fields [][2]string, recovered bool) alertMsg {
	var b strings.Builder
	b.WriteString(title + " " + link + "\n")
	for _, f := range fields {
		b.WriteString(f[0] + ": " + f[1] + "\n")
	}
	return alertMsg{
		Kind: kind, Recovered: recovered, Title: title, Link: link,
		Fields: fields, Plain: strings.TrimRight(b.String(), "\n"),
	}
}

// AlertEventMember 报警记录里一条事件包含的链路。
type AlertEventMember struct {
	Key      string `json:"key"`
	Name     string `json:"name"`
	Resolved bool   `json:"resolved"`
}

// AlertEventRecord 报警记录页的一行：一次通知对应一条，恢复后仍是这一条。
type AlertEventRecord struct {
	ID        string             `json:"id"`
	Kind      string             `json:"kind,omitempty"`
	Severity  string             `json:"severity,omitempty"`
	Opened    string             `json:"opened"`
	Closed    string             `json:"closed"`
	Headline  string             `json:"headline"`
	Judgment  string             `json:"judgment"`
	Lines     []string           `json:"lines"`
	Links     int                `json:"links"`
	Recovered int                `json:"recovered"`
	Open      bool               `json:"open"`
	Acked     bool               `json:"acked"`
	AckUntil  string             `json:"ack_until,omitempty"`
	AckBy     string             `json:"ack_by,omitempty"`
	AckReason string             `json:"ack_reason,omitempty"`
	Suspects  []MatrixSuspect    `json:"suspects,omitempty"`
	Members   []AlertEventMember `json:"members"`
}

// ListAlertEvents 返回与时间窗有交集的事件（最多 500 条）。opened、closed 为可排序的本地时间字符串。
func ListAlertEvents(start, end string) []AlertEventRecord {
	out := []AlertEventRecord{}
	if g.Db == nil {
		return out
	}
	rows, err := g.Db.Query(`SELECT state, closed FROM alert_event WHERE opened <= ? AND (closed = '' OR closed >= ?) ORDER BY opened DESC LIMIT 500`, end, start)
	if err != nil {
		seelog.Error("[func:ListAlertEvents] ", err)
		return out
	}
	defer rows.Close()
	now := time.Now()
	for rows.Next() {
		var state, closed string
		if rows.Scan(&state, &closed) != nil {
			continue
		}
		ev := &alertEvent{}
		if json.Unmarshal([]byte(state), ev) != nil || ev.ID == "" {
			continue
		}
		acked := !ev.AckedUntil.IsZero() && (now.Before(ev.AckedUntil) || ev.AckReason != "")
		ackUntil := ""
		if !ev.AckedUntil.IsZero() {
			ackUntil = ev.AckedUntil.Format("2006-01-02 15:04:05")
		}
		sev := ev.Severity
		if sev == "" {
			sev = "critical"
		}
		rec := AlertEventRecord{
			ID: ev.ID, Kind: ev.Kind, Severity: sev, Opened: ev.Opened.Format("2006-01-02 15:04:05"), Closed: closed,
			Headline: ev.Headline, Judgment: ev.Judgment, Lines: ev.Lines, Suspects: ev.Suspects,
			Links: len(ev.Members), Open: closed == "",
			Acked: acked, AckUntil: ackUntil, AckBy: ev.AckBy, AckReason: ev.AckReason,
		}
		if rec.Lines == nil {
			rec.Lines = []string{}
		}
		for k, name := range ev.Members {
			done := ev.Resolved[k]
			if done {
				rec.Recovered++
			}
			rec.Members = append(rec.Members, AlertEventMember{Key: k, Name: name, Resolved: done})
		}
		sort.Slice(rec.Members, func(i, j int) bool { return rec.Members[i].Name < rec.Members[j].Name })
		out = append(out, rec)
	}
	return out
}
