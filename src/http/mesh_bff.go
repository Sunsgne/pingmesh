package http

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/zenlenet/pingmesh/src/funcs"
	"github.com/zenlenet/pingmesh/src/g"
)

// bffCache 极轻量单飞短缓存：避免多用户同时打开矩阵/拓扑/报警页时向全网探针重复扇出请求。
type bffCacheEntry struct {
	payload []byte
	expires time.Time
}

type bffInflight struct {
	done    chan struct{}
	payload []byte
}

type bffCache struct {
	mu       sync.Mutex
	entries  map[string]bffCacheEntry
	inflight map[string]*bffInflight
}

func newBFFCache() *bffCache {
	return &bffCache{
		entries:  map[string]bffCacheEntry{},
		inflight: map[string]*bffInflight{},
	}
}

func (c *bffCache) getOrCompute(key string, ttl time.Duration, bypass bool, compute func() []byte) []byte {
	now := time.Now()
	c.mu.Lock()
	if !bypass {
		if e, ok := c.entries[key]; ok && now.Before(e.expires) {
			c.mu.Unlock()
			return e.payload
		}
	}
	if in, ok := c.inflight[key]; ok {
		c.mu.Unlock()
		<-in.done
		return in.payload
	}
	in := &bffInflight{done: make(chan struct{})}
	c.inflight[key] = in
	c.mu.Unlock()

	data := compute()

	c.mu.Lock()
	in.payload = data
	close(in.done)
	delete(c.inflight, key)
	if len(data) > 0 && ttl > 0 {
		// 简单容量防膨胀
		if len(c.entries) > 64 {
			for k, v := range c.entries {
				if time.Now().After(v.expires) {
					delete(c.entries, k)
				}
			}
		}
		c.entries[key] = bffCacheEntry{payload: data, expires: time.Now().Add(ttl)}
	}
	c.mu.Unlock()
	return data
}

var (
	matrixBFFCache   = newBFFCache()
	topologyBFFCache = newBFFCache()
	alertsBFFCache   = newBFFCache()
)

// fetchPeerJSON 带 HMAC 签名并发拉取探测节点 JSON（复用 SharedTransport 连接池）。
// 注意：不要手动设置 Accept-Encoding 头，以便 Go http.Transport 自动协商 gzip 并透明解压 resp.Body。
func fetchPeerJSON(ctx context.Context, rawURL string, timeout time.Duration, out interface{}) error {
	signed := g.SignURL(rawURL, g.GetPassword())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, signed, nil)
	if err != nil {
		return err
	}
	client := g.NewHTTPClient(timeout)
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("status %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return err
	}
	return json.Unmarshal(body, out)
}

func meshMembersSorted() (members []g.NetworkMember, selfAddr string, port int) {
	netMap := g.SnapshotNetwork()
	g.CfgLock.RLock()
	selfAddr = g.Cfg.Addr
	port = g.Cfg.Port
	g.CfgLock.RUnlock()
	for _, m := range netMap {
		if m.Pingmesh && m.Addr != "" {
			members = append(members, m)
		}
	}
	sort.Slice(members, func(i, j int) bool {
		if members[i].Name != members[j].Name {
			return members[i].Name < members[j].Name
		}
		return members[i].Addr < members[j].Addr
	})
	return members, selfAddr, port
}

func evalCellRuleHealth(cell PingmeshCell, rule map[string]string) (bool, string) {
	if cell.Points <= 0 {
		return true, ""
	}
	thdD, _ := strconv.ParseFloat(rule["Thdavgdelay"], 64)
	thdL, _ := strconv.ParseFloat(rule["Thdloss"], 64)
	thdJ, _ := strconv.ParseFloat(rule["Thdjitter"], 64)
	rise, _ := strconv.ParseFloat(rule["Thdriseprct"], 64)
	// 专线动态阈值：结合绝对上限与相对基线涨幅，用该格自身 24h 基线判定，口径与实时告警一致
	effD := funcs.EffectiveDelayThreshold(thdD, rise, cell.Baseline)
	var parts []string
	if thdL > 0 && cell.Loss >= thdL {
		parts = append(parts, fmt.Sprintf("丢包 %.1f%% ≥ %s%%", cell.Loss, rule["Thdloss"]))
	}
	if effD > 0 && cell.AvgDelay >= effD {
		if rise > 0 && cell.Baseline > 0 && effD < thdD {
			parts = append(parts, fmt.Sprintf("延迟 %.1fms ≥ 基线×%.2f(%.0fms)", cell.AvgDelay, 1+rise/100, effD))
		} else {
			parts = append(parts, fmt.Sprintf("延迟 %.1fms ≥ %.0fms", cell.AvgDelay, effD))
		}
	}
	if thdJ > 0 && cell.Jitter >= thdJ {
		parts = append(parts, fmt.Sprintf("抖动 %.1fms ≥ %sms", cell.Jitter, rule["Thdjitter"]))
	}
	if len(parts) > 0 {
		return false, strings.Join(parts, "；")
	}
	return true, ""
}

// buildMatrixDiagnosisFromRows 根据当前矩阵行和告警阈值配置生成实时矩阵根因定位结论。
func buildMatrixDiagnosisFromRows(members []g.NetworkMember, rows map[string]PingmeshRow) funcs.MatrixDiagnosis {
	nameByIP := map[string]string{}
	ruleByPair := map[string]map[string]string{}
	for _, m := range members {
		nameByIP[m.Addr] = m.Name
		for _, r := range m.Topology {
			if t := r["Addr"]; t != "" {
				ruleByPair[m.Addr+"|"+t] = r
			}
		}
	}
	var inputs []funcs.MatrixCellInput
	for _, m := range members {
		row, ok := rows[m.Addr]
		if !ok {
			continue
		}
		for target, cell := range row.Cells {
			if target == m.Addr || cell.Points <= 0 {
				continue
			}
			rule := ruleByPair[m.Addr+"|"+target]
			okCell, detail := evalCellRuleHealth(cell, rule)
			toName := nameByIP[target]
			if toName == "" {
				toName = target
			}
			inputs = append(inputs, funcs.MatrixCellInput{
				FromIP:   m.Addr,
				FromName: m.Name,
				ToIP:     target,
				ToName:   toName,
				OK:       okCell,
				Delay:    cell.AvgDelay,
				Loss:     cell.Loss,
				Detail:   detail,
			})
		}
	}
	return funcs.DiagnoseCells(inputs)
}

func configMeshBFFRoutes() {
	// 1. 矩阵聚合 BFF：1 次请求返回全网 N 个节点 Pingmesh 行 + 不可达清单 + 实时根因诊断，取代前端 N 次代理扇出。
	http.HandleFunc("/api/mesh/matrix.json", func(w http.ResponseWriter, r *http.Request) {
		if !AuthData(r) {
			deny(w)
			return
		}
		r.ParseForm()
		mins := 15
		if v, err := strconv.Atoi(r.FormValue("mins")); err == nil && v > 0 && v <= 30*24*60 {
			mins = v
		}
		startStr := strings.TrimSpace(r.FormValue("start"))
		endStr := strings.TrimSpace(r.FormValue("end"))
		fresh := r.FormValue("fresh") == "1"
		epoch := g.GetEpoch()
		cacheKey := fmt.Sprintf("ep=%d|m=%d|s=%s|e=%s", epoch, mins, startStr, endStr)
		ttl := 5 * time.Second
		if startStr != "" && endStr != "" {
			ttl = 15 * time.Second
		}
		data := matrixBFFCache.getOrCompute(cacheKey, ttl, fresh, func() []byte {
			members, selfAddr, port := meshMembersSorted()
			q := url.Values{}
			if startStr != "" && endStr != "" {
				q.Set("start", startStr)
				q.Set("end", endStr)
			} else {
				q.Set("mins", strconv.Itoa(mins))
			}
			qs := q.Encode()

			rowsMap := make(map[string]PingmeshRow, len(members))
			failed := make([]string, 0)
			var mu sync.Mutex
			var wg sync.WaitGroup
			sem := make(chan struct{}, 10)
			ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
			defer cancel()

			for _, m := range members {
				if m.Addr == selfAddr {
					row := localPingmeshRow(ctx, mins, startStr, endStr)
					mu.Lock()
					rowsMap[m.Addr] = row
					mu.Unlock()
					continue
				}
				wg.Add(1)
				sem <- struct{}{}
				go func(member g.NetworkMember) {
					defer wg.Done()
					defer func() { <-sem }()
					u := fmt.Sprintf("http://%s:%d/api/pingmesh.json?%s", member.Addr, port, qs)
					var row PingmeshRow
					if err := fetchPeerJSON(ctx, u, 8*time.Second, &row); err != nil {
						mu.Lock()
						failed = append(failed, member.Addr)
						mu.Unlock()
						return
					}
					if row.From == "" {
						row.From = member.Addr
					}
					if row.FromName == "" {
						row.FromName = member.Name
					}
					if row.Cells == nil {
						row.Cells = map[string]PingmeshCell{}
					}
					mu.Lock()
					rowsMap[member.Addr] = row
					mu.Unlock()
				}(m)
			}
			wg.Wait()
			sort.Strings(failed)
			diag := buildMatrixDiagnosisFromRows(members, rowsMap)
			// 如果主节点在实时短窗内有更新的告警快照，直接融合用于精确诊断
			if startStr == "" && endStr == "" && mins <= 15 && diag.BadCells == 0 {
				if liveDiag := funcs.CurrentMatrixDiagnosis(); liveDiag.BadCells > 0 {
					diag = liveDiag
				}
			}
			out := map[string]interface{}{
				"status":      "true",
				"epoch":       epoch,
				"mins":        mins,
				"start":       startStr,
				"end":         endStr,
				"generatedAt": time.Now().Format("2006-01-02 15:04:05"),
				"rows":        rowsMap,
				"failed":      failed,
				"diagnosis":   diag,
			}
			b, _ := json.Marshal(out)
			return b
		})
		w.Header().Set("Content-Type", "application/json; charset=UTF-8")
		w.Write(data)
	})

	// 2. 拓扑聚合 BFF：实时模式零等待复用主节点 10s 巡检内存快照；历史模式服务端并发汇总。
	http.HandleFunc("/api/mesh/topology.json", func(w http.ResponseWriter, r *http.Request) {
		if !AuthData(r) {
			deny(w)
			return
		}
		r.ParseForm()
		startStr := strings.TrimSpace(r.FormValue("start"))
		endStr := strings.TrimSpace(r.FormValue("end"))
		useRange := startStr != "" && endStr != ""
		fresh := r.FormValue("fresh") == "1"
		epoch := g.GetEpoch()
		cacheKey := fmt.Sprintf("ep=%d|s=%s|e=%s", epoch, startStr, endStr)
		ttl := 5 * time.Second
		if useRange {
			ttl = 15 * time.Second
		}

		data := topologyBFFCache.getOrCompute(cacheKey, ttl, fresh, func() []byte {
			members, selfAddr, port := meshMembersSorted()
			statusMap := make(map[string]map[string]string, len(members))
			failed := make([]string, 0)
			source := "live-pull"

			// 实时模式优先直接命中主节点最近 25 秒的巡检快照（0 额外 HTTP 扇出）
			if !useRange && !fresh {
				if snaps, snapAt := funcs.LatestHealthSnapshots(); len(snaps) > 0 && time.Since(snapAt) <= 25*time.Second {
					source = "master-cache"
					type linkMetric struct {
						D float64 `json:"d"`
						L float64 `json:"l"`
						J float64 `json:"j"`
					}
					metricsMap := make(map[string]map[string]linkMetric, len(members))
					for _, m := range members {
						snap, ok := snaps[m.Addr]
						if !ok {
							failed = append(failed, m.Addr)
							continue
						}
						row := make(map[string]string, len(m.Topology))
						mrow := make(map[string]linkMetric, len(m.Topology))
						for _, rule := range m.Topology {
							t := rule["Addr"]
							if t == "" || t == m.Addr {
								continue
							}
							if h, has := snap.Links[t]; has {
								if h.OK {
									row[t] = "true"
								} else {
									row[t] = "false"
								}
								mrow[t] = linkMetric{D: h.AvgDelay, L: h.Loss, J: h.Jitter}
							}
						}
						statusMap[m.Addr] = row
						metricsMap[m.Addr] = mrow
					}
					sort.Strings(failed)
					out := map[string]interface{}{
						"status":      "true",
						"source":      source,
						"epoch":       epoch,
						"generatedAt": snapAt.Format("2006-01-02 15:04:05"),
						"links":       statusMap,
						"metrics":     metricsMap,
						"failed":      failed,
						"diagnosis":   funcs.CurrentMatrixDiagnosis(),
					}
					b, _ := json.Marshal(out)
					return b
				}
			}

			// 历史回放模式或非主节点/无缓存时，服务端并发拉取各探针
			var mu sync.Mutex
			var wg sync.WaitGroup
			sem := make(chan struct{}, 10)
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			q := url.Values{}
			if useRange {
				q.Set("start", startStr)
				q.Set("end", endStr)
				source = "history-pull"
			}
			qs := q.Encode()

			for _, m := range members {
				if m.Addr == selfAddr {
					row := make(map[string]string, len(m.Topology))
					for _, rule := range m.Topology {
						t := rule["Addr"]
						if t == "" || t == m.Addr {
							continue
						}
						var ok bool
						if useRange {
							ok = funcs.CheckAlertStatusInRange(rule, startStr, endStr)
						} else {
							ok = funcs.CheckAlertStatus(rule)
						}
						if ok {
							row[t] = "true"
						} else {
							row[t] = "false"
						}
					}
					mu.Lock()
					statusMap[m.Addr] = row
					mu.Unlock()
					continue
				}
				wg.Add(1)
				sem <- struct{}{}
				go func(member g.NetworkMember) {
					defer wg.Done()
					defer func() { <-sem }()
					u := fmt.Sprintf("http://%s:%d/api/topology.json", member.Addr, port)
					if qs != "" {
						u += "?" + qs
					}
					var row map[string]string
					if err := fetchPeerJSON(ctx, u, 10*time.Second, &row); err != nil {
						mu.Lock()
						failed = append(failed, member.Addr)
						mu.Unlock()
						return
					}
					mu.Lock()
					statusMap[member.Addr] = row
					mu.Unlock()
				}(m)
			}
			wg.Wait()
			sort.Strings(failed)

			// 根据汇总拓扑状态构造矩阵定位视图
			var diag funcs.MatrixDiagnosis
			if !useRange {
				diag = funcs.CurrentMatrixDiagnosis()
			}
			if diag.TotalCells == 0 {
				nameByIP := map[string]string{}
				for _, m := range members {
					nameByIP[m.Addr] = m.Name
				}
				var inputs []funcs.MatrixCellInput
				for _, m := range members {
					row := statusMap[m.Addr]
					for t, st := range row {
						if t == m.Addr {
							continue
						}
						toName := nameByIP[t]
						if toName == "" {
							toName = t
						}
						inputs = append(inputs, funcs.MatrixCellInput{
							FromIP: m.Addr, FromName: m.Name, ToIP: t, ToName: toName, OK: st == "true",
						})
					}
				}
				diag = funcs.DiagnoseCells(inputs)
			}
			out := map[string]interface{}{
				"status":      "true",
				"source":      source,
				"epoch":       epoch,
				"generatedAt": time.Now().Format("2006-01-02 15:04:05"),
				"links":       statusMap,
				"failed":      failed,
				"diagnosis":   diag,
			}
			b, _ := json.Marshal(out)
			return b
		})
		w.Header().Set("Content-Type", "application/json; charset=UTF-8")
		w.Write(data)
	})

	// 3. 告警中心聚合 BFF：1 次请求返回事件列表 + 全局屏蔽 + 节点屏蔽 + 可选链路明细，取代 ~38 次前端扇出。
	http.HandleFunc("/api/mesh/alerts.json", func(w http.ResponseWriter, r *http.Request) {
		if !AuthData(r) {
			deny(w)
			return
		}
		r.ParseForm()
		startStr := strings.TrimSpace(r.FormValue("start"))
		endStr := strings.TrimSpace(r.FormValue("end"))
		dtStr := strings.TrimSpace(r.FormValue("dt"))
		if startStr == "" || endStr == "" {
			if dtStr != "" && len(dtStr) == 8 {
				t, err := time.Parse("20060102", dtStr)
				if err == nil {
					startStr = t.Format("2006-01-02") + " 00:00:00"
					endStr = t.Format("2006-01-02") + " 23:59:59"
				}
			}
		}
		if startStr == "" || endStr == "" {
			now := time.Now()
			startStr = now.Format("2006-01-02") + " 00:00:00"
			endStr = now.Format("2006-01-02") + " 23:59:59"
		}
		includeDetails := r.FormValue("details") != "0"
		fresh := r.FormValue("fresh") == "1"
		cacheKey := fmt.Sprintf("s=%s|e=%s|d=%v|rev=%d", startStr, endStr, includeDetails, funcs.AlertStateRev())

		data := alertsBFFCache.getOrCompute(cacheKey, 5*time.Second, fresh, func() []byte {
			members, selfAddr, port := meshMembersSorted()
			events := funcs.ListAlertEvents(startStr, endStr)
			globalMutes := funcs.ListGlobalMutes()
			if globalMutes == nil {
				globalMutes = []funcs.GlobalMuteRow{}
			}

			var (
				allDetails []map[string]interface{}
				allMutes   []map[string]interface{}
				failed     []string
				mu         sync.Mutex
				wg         sync.WaitGroup
				sem        = make(chan struct{}, 10)
			)
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()

			// 本地节点直接查询 SQLite，零 HTTP 环回开销
			localMutes := func() []map[string]interface{} {
				var res []map[string]interface{}
				if g.Db == nil {
					return res
				}
				now := time.Now().Format("2006-01-02 15:04:05")
				rows, err := g.Db.QueryContext(ctx, `SELECT target, reason, muteduntil, createdby FROM alertmute WHERE muteduntil > ? ORDER BY muteduntil ASC`, now)
				if err != nil {
					return res
				}
				defer rows.Close()
				for rows.Next() {
					var target, reason, until, by string
					if rows.Scan(&target, &reason, &until, &by) == nil {
						res = append(res, map[string]interface{}{
							"target": target, "reason": reason, "muteduntil": until, "createdby": by,
						})
					}
				}
				return res
			}
			localAlerts := func() []map[string]interface{} {
				var res []map[string]interface{}
				if g.Db == nil {
					return res
				}
				rows, err := g.Db.QueryContext(ctx, `SELECT id, logtime, targetip, targetname, ifnull(tracert,''), ifnull(fromip,''), ifnull(fromname,''), ifnull(alerttype,''), ifnull(reason,''), ifnull(tag,''), ifnull(avgdelay,0), ifnull(loss,0), ifnull(jitter,0), ifnull(ack,0), ifnull(acktime,''), ifnull(ackby,''), ifnull(ackreason,'') FROM alertlog WHERE logtime >= ? AND logtime <= ? ORDER BY logtime DESC LIMIT 300`, startStr[:minLen(len(startStr), 16)], endStr[:minLen(len(endStr), 16)])
				if err != nil {
					return res
				}
				defer rows.Close()
				for rows.Next() {
					var id, ack int
					var logtime, tip, tname, tr, fip, fname, atype, reason, tag, ackt, ackb, ackr string
					var avg, loss, jit float64
					if rows.Scan(&id, &logtime, &tip, &tname, &tr, &fip, &fname, &atype, &reason, &tag, &avg, &loss, &jit, &ack, &ackt, &ackb, &ackr) == nil {
						if fip == "" {
							fip = selfAddr
						}
						res = append(res, map[string]interface{}{
							"Id": id, "Logtime": logtime, "Targetip": tip, "Targetname": tname, "Tracert": tr,
							"Fromip": fip, "Fromname": fname, "AlertType": atype, "Reason": reason,
							"Tag": tag, "AvgDelay": avg, "Loss": loss, "Jitter": jit,
							"Ack": ack, "Acktime": ackt, "Ackby": ackb, "Ackreason": ackr,
						})
					}
				}
				return res
			}

			// 若本机不是主节点且配置了主节点，从主节点拉取权威事件与全局屏蔽
			if !g.IsActingMaster() {
				if masterEp := g.MasterEndpoint(); masterEp != "" && !g.IsSelfEndpoint(masterEp) {
					q := url.Values{}
					q.Set("start", startStr)
					q.Set("end", endStr)
					var remoteEvents struct {
						Events []funcs.AlertEventRecord `json:"events"`
					}
					if err := fetchPeerJSON(ctx, "http://"+masterEp+"/api/alertevents.json?"+q.Encode(), 5*time.Second, &remoteEvents); err == nil && remoteEvents.Events != nil {
						events = remoteEvents.Events
					}
					var remoteGM struct {
						Mutes []funcs.GlobalMuteRow `json:"mutes"`
					}
					if err := fetchPeerJSON(ctx, "http://"+masterEp+"/api/globalmute.json?action=list", 5*time.Second, &remoteGM); err == nil && remoteGM.Mutes != nil {
						globalMutes = remoteGM.Mutes
					}
				}
			}

			// 并发拉取各节点本地屏蔽与（可选）链路明细
			alertQS := url.Values{}
			alertQS.Set("start", startStr)
			alertQS.Set("end", endStr)
			if dtStr != "" {
				alertQS.Set("dt", dtStr)
			}
			aqs := alertQS.Encode()

			for _, m := range members {
				if m.Addr == selfAddr {
					mu.Lock()
					for _, it := range localMutes() {
						it["_agent"] = m.Addr
						it["_agentName"] = m.Name
						allMutes = append(allMutes, it)
					}
					if includeDetails {
						for _, it := range localAlerts() {
							it["_agent"] = m.Addr
							if fn, _ := it["Fromname"].(string); fn == "" {
								it["Fromname"] = m.Name
							}
							allDetails = append(allDetails, it)
						}
					}
					mu.Unlock()
					continue
				}
				wg.Add(1)
				sem <- struct{}{}
				go func(member g.NetworkMember) {
					defer wg.Done()
					defer func() { <-sem }()
					var muteResp struct {
						Mutes    []map[string]interface{} `json:"mutes"`
						From     string                   `json:"from"`
						FromName string                   `json:"fromname"`
					}
					uMute := fmt.Sprintf("http://%s:%d/api/mute.json?action=list", member.Addr, port)
					if err := fetchPeerJSON(ctx, uMute, 5*time.Second, &muteResp); err == nil {
						mu.Lock()
						for _, it := range muteResp.Mutes {
							it["_agent"] = member.Addr
							it["_agentName"] = member.Name
							allMutes = append(allMutes, it)
						}
						mu.Unlock()
					}
					if !includeDetails {
						return
					}
					var alertTuple []json.RawMessage
					uAlert := fmt.Sprintf("http://%s:%d/api/alert.json?%s", member.Addr, port, aqs)
					if err := fetchPeerJSON(ctx, uAlert, 6*time.Second, &alertTuple); err != nil {
						mu.Lock()
						failed = append(failed, member.Addr)
						mu.Unlock()
						return
					}
					if len(alertTuple) < 2 {
						return
					}
					var nodeAlerts []map[string]interface{}
					if err := json.Unmarshal(alertTuple[1], &nodeAlerts); err != nil {
						return
					}
					mu.Lock()
					for _, it := range nodeAlerts {
						it["_agent"] = member.Addr
						allDetails = append(allDetails, it)
					}
					mu.Unlock()
				}(m)
			}
			wg.Wait()
			sort.Strings(failed)
			if allDetails == nil {
				allDetails = []map[string]interface{}{}
			}
			if allMutes == nil {
				allMutes = []map[string]interface{}{}
			}
			sort.Slice(allDetails, func(i, j int) bool {
				ti, _ := allDetails[i]["Logtime"].(string)
				tj, _ := allDetails[j]["Logtime"].(string)
				return ti > tj
			})
			out := map[string]interface{}{
				"status":      "true",
				"generatedAt": time.Now().Format("2006-01-02 15:04:05"),
				"events":      events,
				"globalMutes": globalMutes,
				"mutes":       allMutes,
				"details":     allDetails,
				"failed":      failed,
			}
			b, _ := json.Marshal(out)
			return b
		})
		w.Header().Set("Content-Type", "application/json; charset=UTF-8")
		w.Write(data)
	})
}

func minLen(a, b int) int {
	if a < b {
		return a
	}
	return b
}
