package http

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/cihub/seelog"
	"github.com/zenlenet/pingmesh/src/funcs"
	"github.com/zenlenet/pingmesh/src/g"
)

// 告警运维接口: 屏蔽(暂停)告警 / 确认告警 / ASN 查询。
// 屏蔽与确认数据存储在产生告警的源节点上, 页面通过 proxy 路由到对应节点,
// 因此鉴权采用集群互信(AuthData)。

// actorName 操作人: 本机登录会话以会话用户为准(不信任参数), 节点转发时沿用管理端填写的 by
func actorName(r *http.Request) string {
	if s := GetSession(r); s != nil {
		return s.Username
	}
	return r.FormValue("by")
}

func configOpsRoutes() {

	// 屏蔽管理: action=list|add|del
	http.HandleFunc("/api/mute.json", func(w http.ResponseWriter, r *http.Request) {
		// 节点签名只能校验一次(nonce 防重放会消耗), 结果复用
		isAgent := AuthAgent(r)
		if !isAgent && !AuthUser(r) {
			deny(w)
			return
		}
		r.ParseForm()
		action := r.FormValue("action")
		if action == "add" || action == "del" {
			// 变更屏蔽需管理员, 或经节点 HMAC(管理端 proxy 签名转发)
			if !isAgent && !AuthAdmin(r) {
				deny(w)
				return
			}
		}
		now := time.Now().Format("2006-01-02 15:04:05")
		switch action {
		case "add":
			target := r.FormValue("target")
			reason := r.FormValue("reason")
			by := actorName(r)
			minutes, _ := strconv.Atoi(r.FormValue("minutes"))
			if target == "" || minutes <= 0 {
				renderErr(w, "参数错误: 需要 target 与 minutes(>0)")
				return
			}
			until := time.Now().Add(time.Duration(minutes) * time.Minute).Format("2006-01-02 15:04:05")
			g.DLock.Lock()
			_, err := g.Db.Exec("REPLACE INTO alertmute(target, reason, muteduntil, createdby, created_at) values(?,?,?,?,?)",
				target, reason, until, by, now)
			g.DLock.Unlock()
			if err != nil {
				renderErr(w, err.Error())
				return
			}
			seelog.Info("[func:/api/mute.json] mute ", target, " until ", until, " by ", by, " reason: ", reason)
			renderOk(w, map[string]interface{}{"muteduntil": until})
		case "del":
			target := r.FormValue("target")
			g.DLock.Lock()
			g.Db.Exec("DELETE FROM alertmute WHERE target = ?", target)
			g.DLock.Unlock()
			seelog.Info("[func:/api/mute.json] unmute ", target)
			renderOk(w, nil)
		default: // list
			type muteRow struct {
				Target     string `json:"target"`
				Targetname string `json:"targetname"`
				Reason     string `json:"reason"`
				Muteduntil string `json:"muteduntil"`
				Createdby  string `json:"createdby"`
			}
			out := []muteRow{}
			rows, err := g.Db.Query("SELECT target, ifnull(reason,''), muteduntil, ifnull(createdby,'') FROM alertmute WHERE muteduntil > ?", now)
			if err == nil {
				for rows.Next() {
					m := muteRow{}
					if rows.Scan(&m.Target, &m.Reason, &m.Muteduntil, &m.Createdby) == nil {
						if n, ok := g.Cfg.Network[m.Target]; ok {
							m.Targetname = n.Name
						} else {
							m.Targetname = m.Target
						}
						out = append(out, m)
					}
				}
				rows.Close()
			}
			renderOk(w, map[string]interface{}{"mutes": out, "from": g.Cfg.Addr, "fromname": g.Cfg.Name})
		}
	})

	// 告警确认(已知晓+原因)
	http.HandleFunc("/api/alertack.json", func(w http.ResponseWriter, r *http.Request) {
		// 确认会抑制本次故障的后续提醒, 需管理员(或管理端经 proxy 的节点签名转发)
		isAgent := AuthAgent(r)
		if !isAgent && !AuthAdmin(r) {
			deny(w)
			return
		}
		r.ParseForm()
		id, _ := strconv.ParseInt(r.FormValue("id"), 10, 64)
		reason := r.FormValue("reason")
		by := actorName(r)
		if id <= 0 {
			renderErr(w, "参数错误: 需要告警 id")
			return
		}
		g.DLock.Lock()
		_, err := g.Db.Exec("UPDATE alertlog SET ack=1, ackreason=?, ackby=?, acktime=? WHERE rowid=?",
			reason, by, time.Now().Format("2006-01-02 15:04:05"), id)
		var targetip string
		g.Db.QueryRow("SELECT targetip FROM alertlog WHERE rowid=?", id).Scan(&targetip)
		g.DLock.Unlock()
		if err != nil {
			renderErr(w, err.Error())
			return
		}
		// 确认联动: 本次故障期间不再重复提醒
		if targetip != "" {
			funcs.AckIncident(targetip)
		}
		seelog.Info("[func:/api/alertack.json] ack #", id, " by ", by, " reason: ", reason)
		renderOk(w, nil)
	})

	// 主节点事件级确认: 直接停止该事件在主节点上的持续提醒(24h)
	http.HandleFunc("/api/alertevent/ack.json", func(w http.ResponseWriter, r *http.Request) {
		if !AuthAdmin(r) {
			deny(w)
			return
		}
		r.ParseForm()
		id := r.FormValue("id")
		from := r.FormValue("from")
		target := r.FormValue("target")
		reason := r.FormValue("reason")
		by := actorName(r)
		if id != "" {
			if err := funcs.AckEventByID(id, by, reason); err != nil {
				renderErr(w, err.Error())
				return
			}
			seelog.Info("[func:/api/alertevent/ack.json] ack event #", id, " by ", by, " reason: ", reason)
			renderOk(w, nil)
			return
		}
		if from != "" && target != "" {
			n := funcs.AckEventsForLink(from, target, by, reason)
			seelog.Info("[func:/api/alertevent/ack.json] ack link ", from, "->", target, " matched=", n, " by ", by)
			renderOk(w, map[string]interface{}{"matched": n})
			return
		}
		renderErr(w, "参数错误: 需要事件 id 或 from+target")
	})

	// 主节点全局屏蔽管理(action=list|add|del): 全网生效并同步至备机，无需逐个 Agent 配置
	http.HandleFunc("/api/globalmute.json", func(w http.ResponseWriter, r *http.Request) {
		if !AuthData(r) {
			deny(w)
			return
		}
		r.ParseForm()
		action := r.FormValue("action")
		if action == "add" || action == "del" {
			if !AuthAdmin(r) {
				deny(w)
				return
			}
		}
		switch action {
		case "add":
			target := r.FormValue("target")
			reason := r.FormValue("reason")
			by := actorName(r)
			minutes, _ := strconv.Atoi(r.FormValue("minutes"))
			until, err := funcs.AddGlobalMute(target, reason, by, minutes)
			if err != nil {
				renderErr(w, err.Error())
				return
			}
			seelog.Info("[func:/api/globalmute.json] global mute ", target, " until ", until, " by ", by, " reason: ", reason)
			renderOk(w, map[string]interface{}{"muteduntil": until})
		case "del":
			target := r.FormValue("target")
			if err := funcs.DelGlobalMute(target); err != nil {
				renderErr(w, err.Error())
				return
			}
			seelog.Info("[func:/api/globalmute.json] global unmute ", target)
			renderOk(w, nil)
		default:
			renderOk(w, map[string]interface{}{"mutes": funcs.ListGlobalMutes()})
		}
	})

	// 告警总开关: GET 查询当前状态; POST(管理员)一键开启/暂停全局告警通知并实时同步全网节点
	http.HandleFunc("/api/alert/switch.json", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			if !AuthData(r) {
				deny(w)
				return
			}
			renderOk(w, map[string]interface{}{"enabled": g.AlertEnabled()})
			return
		}
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !AuthAdmin(r) {
			deny(w)
			return
		}
		r.ParseForm()
		raw := strings.ToLower(strings.TrimSpace(r.FormValue("enabled")))
		var enable bool
		switch raw {
		case "1", "true", "on":
			enable = true
		case "0", "false", "off":
			enable = false
		default:
			renderErr(w, "参数错误: enabled 必须为 1/0 或 true/false")
			return
		}
		g.CfgLock.Lock()
		if g.Cfg.Base == nil {
			g.Cfg.Base = map[string]int{}
		}
		oldVal, hadVal := g.Cfg.Base["Alertenabled"]
		oldMode := make(map[string]string, len(g.Cfg.Mode))
		for k, v := range g.Cfg.Mode {
			oldMode[k] = v
		}
		if enable {
			g.Cfg.Base["Alertenabled"] = 1
		} else {
			g.Cfg.Base["Alertenabled"] = -1
		}
		g.BumpEpochInPlace(&g.Cfg)
		g.CfgLock.Unlock()
		if err := g.SaveConfig(); err != nil {
			// 没存下来就恢复原状, 避免本机已暂停通知而页面和其他节点仍显示开启
			g.CfgLock.Lock()
			if hadVal {
				g.Cfg.Base["Alertenabled"] = oldVal
			} else {
				delete(g.Cfg.Base, "Alertenabled")
			}
			g.Cfg.Mode = oldMode
			g.CfgLock.Unlock()
			renderErr(w, "保存配置失败: "+err.Error())
			return
		}
		by := actorName(r)
		seelog.Infof("[func:/api/alert/switch.json] global alert switch -> %v by %s", enable, by)
		go funcs.BroadcastSyncNow()
		msg := "告警总开关已开启，正在同步至全网节点"
		if !enable {
			msg = "告警总开关已关闭（所有对外通知已暂停），正在同步至全网节点"
		}
		renderOk(w, map[string]interface{}{"enabled": enable, "info": msg})
	})

	// 告警判定诊断: 解释某条链路当前为什么告警/不告警
	http.HandleFunc("/api/alertdiag.json", func(w http.ResponseWriter, r *http.Request) {
		if !AuthData(r) {
			deny(w)
			return
		}
		r.ParseForm()
		target := r.FormValue("target")
		self := g.SnapshotSelfCfg()
		var rule map[string]string
		for _, t := range self.Topology {
			if t["Addr"] == target {
				rule = t
				break
			}
		}
		if rule == nil {
			renderErr(w, "本节点没有对该目标的监测规则")
			return
		}
		sec, _ := strconv.Atoi(rule["Thdchecksec"])
		occ, _ := strconv.Atoi(rule["Thdoccnum"])
		// 与 CheckAlertStatus / evalRuleWindow 统一使用秒级时间窗口，避免临界点计数错位
		since := time.Now().Add(-time.Duration(sec) * time.Second).Format("2006-01-02 15:04:05")
		thdD, _ := strconv.ParseFloat(rule["Thdavgdelay"], 64)
		thdL, _ := strconv.ParseFloat(rule["Thdloss"], 64)
		thdJ, _ := strconv.ParseFloat(rule["Thdjitter"], 64)
		var total, badDelay, badLoss, badJitter, bad int
		row := g.Db.QueryRow(`select count(1),
			ifnull(sum(case when ? > 0 and cast(avgdelay as double) >= ? then 1 else 0 end), 0),
			ifnull(sum(case when ? > 0 and cast(losspk as double) >= ? then 1 else 0 end), 0),
			ifnull(sum(case when ? > 0 and cast(ifnull(jitter,0) as double) >= ? then 1 else 0 end), 0),
			ifnull(sum(case when (? > 0 and cast(avgdelay as double) >= ?)
				or (? > 0 and cast(losspk as double) >= ?)
				or (? > 0 and cast(ifnull(jitter,0) as double) >= ?) then 1 else 0 end), 0)
			from pinglog where logtime >= ? and target = ?`,
			thdD, thdD, thdL, thdL, thdJ, thdJ,
			thdD, thdD, thdL, thdL, thdJ, thdJ,
			since, target)
		row.Scan(&total, &badDelay, &badLoss, &badJitter, &bad)
		muted := false
		var muteUntil, muteReason string
		g.Db.QueryRow("SELECT muteduntil, ifnull(reason,'') FROM alertmute WHERE target = ? AND muteduntil > ?",
			target, time.Now().Format("2006-01-02 15:04:05")).Scan(&muteUntil, &muteReason)
		if muteUntil != "" {
			muted = true
		}
		capacity := sec / g.ProbeCycleSec
		verdict := "normal"
		if bad >= occ && occ > 0 {
			verdict = "alerting"
		}
		hint := ""
		if capacity < occ {
			hint = "窗口太小: " + strconv.Itoa(sec) + "秒最多累计" + strconv.Itoa(capacity) + "个采样点, 永远达不到触发次数" + strconv.Itoa(occ) + ", 请加大窗口或减小次数"
		} else if total == 0 {
			hint = "窗口内没有任何探测数据(节点刚启动或探测未运行)"
		}
		// 拓扑页按历史时间窗口着色时一并给出该窗口的判定, 否则弹窗只反映最近一个检测窗口, 两边对不上
		var rng interface{}
		if rs, re := r.FormValue("start"), r.FormValue("end"); rs != "" && re != "" {
			res := funcs.AlertRangeEvents(rule, rs, re, 30)
			rng = map[string]interface{}{"start": rs, "end": re, "result": res}
		}
		renderOk(w, map[string]interface{}{
			"from": g.Cfg.Addr, "fromname": g.Cfg.Name,
			"target": target, "rule": rule, "range": rng,
			"window_sec": sec, "capacity": capacity, "occ": occ,
			"total": total, "bad": bad,
			"bad_delay": badDelay, "bad_loss": badLoss, "bad_jitter": badJitter,
			"muted": muted, "mute_until": muteUntil, "mute_reason": muteReason,
			"verdict": verdict, "hint": hint,
		})
	})

	// 全网矩阵实时故障点定位：基于全矩阵交叉反证 + 迭代集合覆盖，精准识别节点双向/出向/入向/多点/孤立链路故障
	http.HandleFunc("/api/matrix/diagnose.json", func(w http.ResponseWriter, r *http.Request) {
		if !AuthData(r) {
			deny(w)
			return
		}
		diag := funcs.CurrentMatrixDiagnosis()
		renderOk(w, map[string]interface{}{"diagnosis": diag})
	})

	// ASN 查询: 基于 RIPE NCC(权威 RIR)的 RIPEstat 接口, 24h 内存缓存
	http.HandleFunc("/api/asn.json", func(w http.ResponseWriter, r *http.Request) {
		if !AuthData(r) {
			deny(w)
			return
		}
		r.ParseForm()
		host := r.FormValue("ip")
		if host == "" {
			renderErr(w, "参数错误: 需要 ip(或域名)")
			return
		}
		// 域名先解析
		ip := host
		if !ValidIP4(host) {
			ipaddr, err := net.ResolveIPAddr("ip4", host)
			if err != nil {
				renderErr(w, "域名解析失败: "+err.Error())
				return
			}
			ip = ipaddr.String()
		}
		if info, ok := asnLookup(ip); ok {
			renderOk(w, map[string]interface{}{
				"ip": ip, "asn": info.Asn, "holder": info.Holder, "prefix": info.Prefix,
			})
			return
		}
		renderErr(w, "未查询到 ASN 信息(可能为内网地址或查询超时)")
	})
}

/* ---------- ASN 缓存与查询 ---------- */

type asnInfo struct {
	Asn    int64
	Holder string
	Prefix string
	at     time.Time
}

var (
	asnCache   = map[string]asnInfo{}
	asnCacheMu sync.Mutex
)

func asnLookup(ip string) (asnInfo, bool) {
	asnCacheMu.Lock()
	if c, ok := asnCache[ip]; ok && time.Since(c.at) < 24*time.Hour {
		asnCacheMu.Unlock()
		return c, c.Asn != 0
	}
	asnCacheMu.Unlock()

	client := g.NewHTTPClient(6 * time.Second)
	resp, err := client.Get("https://stat.ripe.net/data/prefix-overview/data.json?resource=" + ip)
	if err != nil {
		seelog.Error("[func:asnLookup] ", err)
		return asnInfo{}, false
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	var out struct {
		Data struct {
			Resource string `json:"resource"`
			Asns     []struct {
				Asn    int64  `json:"asn"`
				Holder string `json:"holder"`
			} `json:"asns"`
		} `json:"data"`
	}
	info := asnInfo{at: time.Now()}
	if json.Unmarshal(body, &out) == nil && len(out.Data.Asns) > 0 {
		info.Asn = out.Data.Asns[0].Asn
		info.Holder = out.Data.Asns[0].Holder
		info.Prefix = out.Data.Resource
	}
	asnCacheMu.Lock()
	asnCache[ip] = info
	asnCacheMu.Unlock()
	return info, info.Asn != 0
}

func pruneAsnCache() {
	asnCacheMu.Lock()
	for k, c := range asnCache {
		if time.Since(c.at) >= 24*time.Hour {
			delete(asnCache, k)
		}
	}
	asnCacheMu.Unlock()
}
