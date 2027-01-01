package funcs

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/cihub/seelog"
	"github.com/zenlenet/pingmesh/src/g"
)

// AlertLinkHealth 单条监测链路的健康快照(供主节点汇总告警)
type AlertLinkHealth struct {
	OK         bool    `json:"ok"`
	Muted      bool    `json:"muted"`
	Name       string  `json:"name"`
	AvgDelay   float64 `json:"avgdelay"`
	Loss       float64 `json:"loss"`
	Jitter     float64 `json:"jitter"`
	PeakDelay  float64 `json:"peakdelay,omitempty"`
	PeakLoss   float64 `json:"peakloss,omitempty"`
	PeakJitter float64 `json:"peakjitter,omitempty"`
	DelayHits  int     `json:"delayhits,omitempty"`
	LossHits   int     `json:"losshits,omitempty"`
	JitterHits int     `json:"jitterhits,omitempty"`
}

// AlertHealthSnapshot 某探测节点对外暴露的告警判定快照
type AlertHealthSnapshot struct {
	From     string                     `json:"from"`
	FromName string                     `json:"fromname"`
	Links    map[string]AlertLinkHealth `json:"links"`
}

// LocalAlertHealth 本节点根据本地 pinglog 生成健康快照(信息收集节点侧)。
// 每目标仅执行一次 SQLite 查询(evalRuleWindow)，同时产出健康判定与峰值统计。
func LocalAlertHealth() AlertHealthSnapshot {
	self := g.SnapshotSelfCfg()
	netMap := g.SnapshotNetwork()
	g.CfgLock.RLock()
	cfgAddr, cfgName := g.Cfg.Addr, g.Cfg.Name
	g.CfgLock.RUnlock()
	out := AlertHealthSnapshot{
		From:     cfgAddr,
		FromName: cfgName,
		Links:    map[string]AlertLinkHealth{},
	}
	for _, v := range self.Topology {
		addr := v["Addr"]
		if addr == "" || addr == self.Addr {
			continue
		}
		ok, b := evalRuleWindow(addr, v)
		h := AlertLinkHealth{
			OK:         ok,
			Muted:      IsMuted(addr),
			Name:       v["Name"],
			AvgDelay:   b.MeanDelay,
			Loss:       b.MeanLoss,
			Jitter:     b.MeanJitter,
			PeakDelay:  b.DelayMax,
			PeakLoss:   b.LossMax,
			PeakJitter: b.JitterMax,
			DelayHits:  b.DelayN,
			LossHits:   b.LossN,
			JitterHits: b.JitterN,
		}
		if n, has := netMap[addr]; has && n.Name != "" {
			h.Name = n.Name
		}
		if b.Samples == 0 {
			if avg, loss, jitter, has := recentStat(addr, 15); has {
				h.AvgDelay, h.Loss, h.Jitter = avg, loss, jitter
			}
		}
		out.Links[addr] = h
	}
	return out
}

func probeHTTPErrorReason(resp *http.Response, err error) string {
	if err != nil {
		var ne net.Error
		if errors.As(err, &ne) && ne.Timeout() {
			return "HTTP 采集超时（网络抖动或节点响应阻塞）"
		}
		msg := g.RedactURLError(err).Error()
		if strings.Contains(msg, "connection refused") {
			return "HTTP 端口拒绝连接（探针进程可能已停止）"
		}
		return "网络不可达（" + msg + "）"
	}
	if resp == nil {
		return "无响应"
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		if resp.Header.Get("X-PingMesh-Auth-Reason") == "clock_skew" {
			skew := resp.Header.Get("X-PingMesh-Clock-Skew")
			// 头里是「主节点时间 - 探针时间」, 换成运维关心的探针快慢
			if sec, err := strconv.ParseInt(skew, 10, 64); err == nil && sec != 0 {
				dir := "慢"
				if sec < 0 {
					dir, sec = "快", -sec
				}
				return fmt.Sprintf("对端时钟偏差：比主节点%s %d 秒，导致签名校验失败（请检查 NTP/VMware 校时）", dir, sec)
			}
			return "对端时钟偏差超出 ±300s 导致签名校验失败（请检查 NTP/VMware 校时）"
		}
		return fmt.Sprintf("HTTP %d 鉴权/验签失败（请检查集群密钥或对端系统时钟）", resp.StatusCode)
	}
	return fmt.Sprintf("HTTP %d 响应异常", resp.StatusCode)
}

func fetchAlertHealth(endpoint string, timeout time.Duration) (AlertHealthSnapshot, bool, string) {
	snap := AlertHealthSnapshot{Links: map[string]AlertLinkHealth{}}
	client := g.NewPeerClient(timeout)
	pwd := g.GetPassword()
	// 优先新接口; 仅在旧 Agent 返回 404 时回退到 topology.json
	url := "http://" + endpoint + "/api/alerthealth.json"
	resp, err := client.Get(g.SignURL(url, pwd))
	if err != nil {
		// 网络不通时直接判不可达; 再试 topology.json 只会把一次巡检的耗时翻倍
		return snap, false, probeHTTPErrorReason(nil, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode == 200 {
		if json.Unmarshal(body, &snap) == nil {
			if snap.Links == nil {
				snap.Links = map[string]AlertLinkHealth{}
			}
			return snap, true, ""
		}
		return snap, false, "快照 JSON 解析失败"
	}
	if resp.StatusCode != http.StatusNotFound {
		return snap, false, probeHTTPErrorReason(resp, nil)
	}
	url = "http://" + endpoint + "/api/topology.json"
	resp2, err := client.Get(g.SignURL(url, pwd))
	if err != nil {
		return snap, false, probeHTTPErrorReason(nil, err)
	}
	defer resp2.Body.Close()
	body, _ = io.ReadAll(io.LimitReader(resp2.Body, 1<<20))
	if resp2.StatusCode != 200 {
		return snap, false, probeHTTPErrorReason(resp2, nil)
	}
	raw := map[string]string{}
	if err := json.Unmarshal(body, &raw); err != nil {
		return snap, false, "旧版拓扑快照 JSON 解析失败"
	}
	for addr, st := range raw {
		snap.Links[addr] = AlertLinkHealth{OK: st == "true", Name: addr}
	}
	return snap, true, ""
}

func nodeHTTPEndpoint(addr string) string {
	g.CfgLock.RLock()
	port := g.Cfg.Port
	g.CfgLock.RUnlock()
	return addr + ":" + strconv.Itoa(port)
}

func topologyRule(member g.NetworkMember, target string, netMap map[string]g.NetworkMember) map[string]string {
	for _, t := range member.Topology {
		if t["Addr"] == target {
			cp := make(map[string]string, len(t))
			for k, v := range t {
				cp[k] = v
			}
			return cp
		}
	}
	// 兜底: 用目标名构造最小规则, 便于通知文案
	name := target
	if n, ok := netMap[target]; ok && n.Name != "" {
		name = n.Name
	}
	return map[string]string{
		"Addr":        target,
		"Name":        name,
		"Thdavgdelay": "200",
		"Thdloss":     "30",
		"Thdchecksec": "900",
		"Thdoccnum":   "3",
	}
}

func masterIncidentKey(from, to string) string {
	return from + "|" + to
}

var (
	masterAlertMu     sync.Mutex
	masterAlertStatus = map[string]bool{} // key=from|to, true=正常

	// 探针节点失联状态跟踪（仅 MasterAlertSweep 单协程读写）
	probeSeenOnline   = map[string]bool{}
	probeDownStreak   = map[string]int{}
	probeUpSince      = map[string]time.Time{}
	probeAlerted      = map[string]bool{}
)

const (
	// 连续 3 轮(~30s)无法访问探针采集接口才判定探针离线，过滤偶发网络抖动
	probeDownThreshold = 3
	// 探针恢复可达满 1 分钟才结单恢复
	probeRecoveryHold = 1 * time.Minute
)

func masterGetStatus(key string) (bool, bool) {
	masterAlertMu.Lock()
	defer masterAlertMu.Unlock()
	v, ok := masterAlertStatus[key]
	return v, ok
}

func masterSetStatus(key string, healthy bool) {
	masterAlertMu.Lock()
	masterAlertStatus[key] = healthy
	masterAlertMu.Unlock()
}

// masterTransition 判断是否要发告警或恢复。
// 进程刚启动时这条链路还没见过，只记基线，不把仍在故障中的链路再发一遍。
const recoveryHold = 2 * time.Minute

// recoveryHoldElapsed 恢复通知要等链路连续正常满 hold。since 为零表示还没开始计时。
func recoveryHoldElapsed(since, now time.Time, hold time.Duration) bool {
	return !since.IsZero() && now.Sub(since) >= hold
}

// sweepLinkIncident 在 incidentMu 保护下完成单条链路本轮的事件状态机流转, 统一所有对
// incidentState 字段的读写, 消除与 AckIncident / reloadOpenEvents 的数据竞争。
// hadEvent 由调用方在加锁前读取 eventOf(key) 得出(避免 incidentMu→eventMu 死锁)。
// 返回: recovered=本轮判定为恢复(需发恢复并结单), startEvent=本轮需要新发告警。
func sweepLinkIncident(key string, haskey, healthy, muted, alertNow, recoveryNow, hadEvent bool, now time.Time) (recovered, startEvent bool) {
	incidentMu.Lock()
	defer incidentMu.Unlock()
	st := incidentGetOrNewLocked(key)
	if healthy {
		if recoveryNow {
			// 连续正常满 2 分钟才算恢复，期间仍按故障计，不会再开一个新事件。
			if st.HealthySince.IsZero() {
				st.HealthySince = now
			}
			if !recoveryHoldElapsed(st.HealthySince, now, recoveryHold) {
				return false, false
			}
			seelog.Info("[func:MasterAlertSweep] recovered ", key)
			recovered = true
			st.BadSince = time.Time{}
			st.MutedSkip = false
			st.AckedUntil = time.Time{}
		}
		st.HealthySince = time.Time{}
		masterSetStatus(key, true)
		return recovered, false
	}

	// 异常。第一次见到只记状态，避免重启后把存量故障再通知一遍；这类链路恢复时也不发恢复。
	st.HealthySince = time.Time{}
	if !haskey {
		masterSetStatus(key, false)
		st.BadSince = now
		seelog.Info("[func:MasterAlertSweep] baseline ", key, " down, skip notify")
		return false, false
	}
	if alertNow {
		masterSetStatus(key, false)
		st.BadSince = now
		st.AckedUntil = time.Time{}
		if muted {
			st.MutedSkip = true
			seelog.Info("[func:MasterAlertSweep] ", key, " muted, notification skipped")
		} else {
			startEvent = true
		}
	} else if muted {
		st.MutedSkip = true
	} else if st.MutedSkip && !hadEvent {
		// 屏蔽结束仍故障：这时才第一次通知，按新事件算，之后也会有对应的恢复
		st.MutedSkip = false
		startEvent = true
		seelog.Info("[func:MasterAlertSweep] ", key, " mute expired but still down")
	}
	if startEvent {
		seelog.Info("[func:MasterAlertSweep] alert ", key)
	}
	return false, startEvent
}

func masterTransition(seen, wasHealthy, nowHealthy bool) (alert, recovery bool) {
	if !seen {
		return false, false
	}
	if nowHealthy && !wasHealthy {
		return false, true
	}
	if !nowHealthy && wasHealthy {
		return true, false
	}
	return false, false
}

// MasterAlertSweep 仅代理主节点执行: 汇总各探测节点健康快照, 统一判定并发送告警。
// 其他节点只负责探测入库 + 暴露 /api/alerthealth.json, 不再自行发邮件/Webhook。
// 巡检每 10 秒一次; 上一轮未结束就跳过, 避免并发判定导致同一告警重复发送
var sweepRunning int32

type sweepResult struct {
	snap   AlertHealthSnapshot
	ok     bool
	reason string
}

var (
	latestSnapsMu sync.RWMutex
	latestSnaps   = map[string]AlertHealthSnapshot{}
	latestSnapsAt time.Time
)

// LatestHealthSnapshots 返回主节点最近一轮巡检采集到的全网健康快照与时间戳，供实时拓扑 BFF 零延迟复用。
func LatestHealthSnapshots() (map[string]AlertHealthSnapshot, time.Time) {
	latestSnapsMu.RLock()
	defer latestSnapsMu.RUnlock()
	if latestSnapsAt.IsZero() {
		return nil, time.Time{}
	}
	out := make(map[string]AlertHealthSnapshot, len(latestSnaps))
	for k, v := range latestSnaps {
		out[k] = v
	}
	return out, latestSnapsAt
}

func MasterAlertSweep() {
	if !g.IsActingMaster() {
		return
	}
	if !atomic.CompareAndSwapInt32(&sweepRunning, 0, 1) {
		return
	}
	defer atomic.StoreInt32(&sweepRunning, 0)
	seelog.Debug("[func:MasterAlertSweep] starting cluster alert sweep")
	remindMin := g.GetBaseInt("Remindmin")
	netMap := g.SnapshotNetwork()
	g.CfgLock.RLock()
	selfAddr := g.Cfg.Addr
	g.CfgLock.RUnlock()

	// 并行拉取各节点快照(串行时每个不可达节点要等满超时, 两三个节点断开一轮就超过 10 秒)
	results := map[string]sweepResult{}
	var resMu sync.Mutex
	var wg sync.WaitGroup
	sem := make(chan struct{}, 16) // 限制并发拉取量, 超大集群也不会每轮炸出成百上千协程
	for addr, member := range netMap {
		if !member.Pingmesh {
			continue
		}
		if addr == selfAddr {
			resMu.Lock()
			results[addr] = sweepResult{snap: LocalAlertHealth(), ok: true}
			resMu.Unlock()
			continue
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(addr string) {
			defer wg.Done()
			defer func() { <-sem }()
			defer func() {
				if r := recover(); r != nil {
					seelog.Error("[func:MasterAlertSweep] fetch panic ", addr, " ", r)
				}
			}()
			snap, ok, reason := fetchAlertHealth(nodeHTTPEndpoint(addr), 4*time.Second)
			resMu.Lock()
			results[addr] = sweepResult{snap: snap, ok: ok, reason: reason}
			resMu.Unlock()
		}(addr)
	}
	wg.Wait()

	// 留存最新全网健康快照供 BFF 拓扑接口秒级复用
	snapCopy := make(map[string]AlertHealthSnapshot, len(results))
	for a, r := range results {
		if r.ok {
			snapCopy[a] = r.snap
		}
	}
	latestSnapsMu.Lock()
	latestSnaps = snapCopy
	latestSnapsAt = time.Now()
	latestSnapsMu.Unlock()

	loadOpenEvents()
	now := time.Now()
	delta := sweepDelta{
		present: map[string]bool{}, reachable: map[string]bool{},
		now: now, remind: time.Duration(remindMin) * time.Minute,
	}
	for addr, member := range netMap {
		if !member.Pingmesh {
			continue
		}
		delta.present[probeKeyPrefix+addr] = true
		for _, rule := range member.Topology {
			if t := rule["Addr"]; t != "" && t != addr {
				delta.present[masterIncidentKey(addr, t)] = true
			}
		}
	}
	var unreachNames []string
	for addr, member := range netMap {
		if !member.Pingmesh {
			continue
		}
		res := results[addr]
		snap, ok := res.snap, res.ok
		pkey := probeKeyPrefix + addr
		if !ok {
			unreachNames = append(unreachNames, endLabel(addr, member.Name))
			seelog.Info("[func:MasterAlertSweep] probe unreachable ", member.Name, " (", addr, "): ", res.reason)
			probeUpSince[addr] = time.Time{}
			probeDownStreak[addr]++
			// 曾见过在线且连续不可达满 3 轮，且未被全局屏蔽，才发探针离线告警
			if probeSeenOnline[addr] && probeDownStreak[addr] >= probeDownThreshold && !probeAlerted[addr] && eventOf(pkey) == "" {
				if !IsGlobalMuted("", addr) {
					probeAlerted[addr] = true
					delta.newProbeBad = append(delta.newProbeBad, probeDownNotice{Addr: addr, Name: member.Name, Reason: res.reason})
				}
			}
			continue
		}
		// 探针可达：记录基线在线，并结算可能的探针离线恢复
		probeSeenOnline[addr] = true
		probeDownStreak[addr] = 0
		if probeAlerted[addr] || eventOf(pkey) != "" {
			if probeUpSince[addr].IsZero() {
				probeUpSince[addr] = now
			}
			if recoveryHoldElapsed(probeUpSince[addr], now, probeRecoveryHold) {
				probeAlerted[addr] = false
				probeUpSince[addr] = time.Time{}
				delta.recovered = append(delta.recovered, pkey)
			}
		} else {
			probeUpSince[addr] = time.Time{}
		}

		delta.reachable[addr] = true
		if snap.FromName == "" {
			snap.FromName = member.Name
		}
		if snap.From == "" {
			snap.From = addr
		}

		// 以配置中的 Topology 为准遍历, 快照缺失的链路视为不可判定(跳过, 避免误报)
		for _, rule := range member.Topology {
			target := rule["Addr"]
			if target == "" || target == addr {
				continue
			}
			h, has := snap.Links[target]
			if !has {
				continue
			}
			key := masterIncidentKey(addr, target)
			old, haskey := masterGetStatus(key)
			healthy := h.OK
			muted := h.Muted || IsGlobalMuted(addr, target)
			l := g.AlertLog{
				Fromname:   snap.FromName,
				Fromip:     addr,
				Targetname: h.Name,
				Targetip:   target,
				Logtime:    now.Format("2006-01-02 15:04"),
			}
			if l.Targetname == "" {
				l.Targetname = rule["Name"]
			}
			r := topologyRule(member, target, netMap)
			for k, v := range rule {
				if v != "" {
					r[k] = v
				}
			}
			cellDetail := ""
			if !h.OK {
				_, cellDetail, _ = classifyBreach(addr, target, r, breachFromHealth(h))
			}
			delta.cells = append(delta.cells, meshCell{
				FromIP: addr, FromName: snap.FromName, ToIP: target, ToName: l.Targetname,
				OK: h.OK, Delay: h.AvgDelay, Loss: h.Loss, Detail: cellDetail,
			})

			alertNow, recoveryNow := masterTransition(haskey, old, healthy)
			// 在加锁前读取 eventOf, 避免 incidentMu→eventMu 的加锁顺序倒置(reloadOpenEvents 的顺序相反)
			hadEvent := eventOf(key) != ""
			recovered, startEvent := sweepLinkIncident(key, haskey, healthy, muted, alertNow, recoveryNow, hadEvent, now)
			if recovered {
				delta.recovered = append(delta.recovered, key)
			}
			if startEvent {
				l.AvgDelay, l.Loss, l.Jitter = h.AvgDelay, h.Loss, h.Jitter
				l.AlertType, l.Reason, l.Tag = classifyBreach(addr, target, r, breachFromHealth(h))
				delta.newBad = append(delta.newBad, pendingNotify{log: l, rule: r, kind: "alert"})
			}
		}
	}
	recordSweepMatrix(delta.cells, unreachNames, now)
	settleEvents(delta)
	seelog.Debug("[func:MasterAlertSweep] finish")
}
