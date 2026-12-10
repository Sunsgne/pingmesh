package funcs

import (
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/cihub/seelog"
	"github.com/zenlenet/pingmesh/src/g"
)

// MatrixSuspect 矩阵交叉定位出的单个根因故障点（节点双向/出向/入向，或孤立点对）
type MatrixSuspect struct {
	Kind       string   `json:"kind"`                 // node_both | node_out | node_in | link_bi | link_uni
	KindLabel  string   `json:"kind_label"`           // 节点双向异常 | 节点出向异常 | 节点入向异常 | 双向链路异常 | 单向链路异常
	Node       string   `json:"node"`                 // 故障节点展示名（点对时为源节点名）
	IP         string   `json:"ip,omitempty"`         // 故障节点 IP
	Peer       string   `json:"peer,omitempty"`       // 点对故障时的对端名
	PeerIP     string   `json:"peer_ip,omitempty"`    // 点对故障时的对端 IP
	Confidence int      `json:"confidence"`           // 置信度 0~100
	Covered    int      `json:"covered"`              // 该故障点解释的异常格数量
	Peers      int      `json:"peers"`                // 涉及的对端节点数
	RowOK      int      `json:"row_ok"`               // 全矩阵视角下该节点行正常数
	RowBad     int      `json:"row_bad"`              // 全矩阵视角下该节点行异常数
	ColOK      int      `json:"col_ok"`               // 全矩阵视角下该节点列正常数
	ColBad     int      `json:"col_bad"`              // 全矩阵视角下该节点列异常数
	MaxLoss    float64  `json:"max_loss,omitempty"`   // 覆盖异常格中的最大丢包率
	MaxDelay   float64  `json:"max_delay,omitempty"`  // 覆盖异常格中的最大延迟
	Evidence   string   `json:"evidence"`             // 矩阵交叉佐证说明
	Cells      []string `json:"cells,omitempty"`      // 覆盖的有向链路键 fromIP|toIP
}

// MatrixBadLink 异常格摘要（供前端矩阵定位详情与高亮使用）
type MatrixBadLink struct {
	FromIP   string  `json:"from_ip"`
	FromName string  `json:"from_name"`
	ToIP     string  `json:"to_ip"`
	ToName   string  `json:"to_name"`
	Delay    float64 `json:"delay"`
	Loss     float64 `json:"loss"`
	Detail   string  `json:"detail,omitempty"`
}

// MatrixDiagnosis 全矩阵实时/快照诊断报告
type MatrixDiagnosis struct {
	Status            string          `json:"status"`                       // healthy | degraded | incident
	Headline          string          `json:"headline"`                     // 简短精准的故障点标题
	Summary           string          `json:"summary"`                      // 详细矩阵归因结论
	TotalCells        int             `json:"total_cells"`                  // 矩阵有效探测格总数
	BadCells          int             `json:"bad_cells"`                    // 异常格总数
	UnreachableProbes []string        `json:"unreachable_probes,omitempty"` // 不可达探针列表
	Suspects          []MatrixSuspect `json:"suspects"`                     // 按置信度与影响面排序的故障点
	BadLinks          []MatrixBadLink `json:"bad_links"`                    // 所有异常格明细
	RootNodes         []string        `json:"root_nodes,omitempty"`         // 定位出的根因节点标识（用于同根因事件归并）
	GeneratedAt       string          `json:"generated_at"`
}

// 缓存主节点最近一次 MasterAlertSweep 收集的全网矩阵快照，供 /api/matrix/diagnose.json 零延迟返回
var (
	lastSweepMu          sync.RWMutex
	lastSweepCells       []meshCell
	lastSweepUnreachable []string
	lastSweepAt          time.Time
)

func recordSweepMatrix(cells []meshCell, unreachable []string, at time.Time) {
	cp := make([]meshCell, len(cells))
	copy(cp, cells)
	ucp := make([]string, len(unreachable))
	copy(ucp, unreachable)
	lastSweepMu.Lock()
	lastSweepCells = cp
	lastSweepUnreachable = ucp
	lastSweepAt = at
	lastSweepMu.Unlock()
}

// CurrentMatrixDiagnosis 返回当前全网实时矩阵诊断报告。
// 优先使用最近 30 秒内 MasterAlertSweep 的缓存快照；过期或非主节点时即时并发采集一次。
func CurrentMatrixDiagnosis() MatrixDiagnosis {
	lastSweepMu.RLock()
	cells := lastSweepCells
	unreach := lastSweepUnreachable
	at := lastSweepAt
	lastSweepMu.RUnlock()

	if time.Since(at) > 30*time.Second || len(cells) == 0 {
		cells, unreach = collectAlertMatrixSnapshot()
		at = time.Now()
		if len(cells) > 0 {
			recordSweepMatrix(cells, unreach, at)
		}
	}
	diag := DiagnoseMatrix(cells, nil)
	diag.UnreachableProbes = unreach
	if !at.IsZero() {
		diag.GeneratedAt = at.Format("2006-01-02 15:04:05")
	}
	return diag
}

// collectAlertMatrixSnapshot 并发采集全网各探测节点的 /api/alerthealth.json 构成完整矩阵。
func collectAlertMatrixSnapshot() ([]meshCell, []string) {
	netMap := g.SnapshotNetwork()
	g.CfgLock.RLock()
	selfAddr := g.Cfg.Addr
	g.CfgLock.RUnlock()

	type resItem struct {
		snap AlertHealthSnapshot
		ok   bool
	}
	results := map[string]resItem{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	sem := make(chan struct{}, 16) // 限制并发拉取量, 与主巡检一致, 避免大集群协程爆炸
	for addr, member := range netMap {
		if !member.Pingmesh {
			continue
		}
		if addr == selfAddr {
			mu.Lock()
			results[addr] = resItem{LocalAlertHealth(), true}
			mu.Unlock()
			continue
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(addr string) {
			defer wg.Done()
			defer func() { <-sem }()
			defer func() {
				if r := recover(); r != nil {
					seelog.Error("[func:collectAlertMatrixSnapshot] fetch panic ", addr, " ", r)
				}
			}()
			snap, ok, _ := fetchAlertHealth(nodeHTTPEndpoint(addr), 4*time.Second)
			mu.Lock()
			results[addr] = resItem{snap, ok}
			mu.Unlock()
		}(addr)
	}
	wg.Wait()

	var cells []meshCell
	var unreach []string
	for addr, member := range netMap {
		if !member.Pingmesh {
			continue
		}
		r := results[addr]
		if !r.ok {
			unreach = append(unreach, endLabel(addr, member.Name))
			continue
		}
		fromName := r.snap.FromName
		if fromName == "" {
			fromName = member.Name
		}
		for _, rule := range member.Topology {
			target := rule["Addr"]
			if target == "" || target == addr {
				continue
			}
			h, has := r.snap.Links[target]
			if !has {
				continue
			}
			toName := h.Name
			if toName == "" {
				toName = rule["Name"]
			}
			detail := ""
			if !h.OK {
				fullRule := topologyRule(member, target, netMap)
				for k, v := range rule {
					if v != "" {
						fullRule[k] = v
					}
				}
				_, detail, _ = classifyBreach(addr, target, fullRule, breachFromHealth(h))
			}
			cells = append(cells, meshCell{
				FromIP: addr, FromName: fromName, ToIP: target, ToName: toName,
				OK: h.OK, Delay: h.AvgDelay, Loss: h.Loss, Detail: detail,
			})
		}
	}
	sort.Strings(unreach)
	return cells, unreach
}

// MatrixCellInput 供外部包(如 BFF 聚合接口)传入矩阵单元格执行根因定位。
type MatrixCellInput struct {
	FromIP   string
	FromName string
	ToIP     string
	ToName   string
	OK       bool
	Delay    float64
	Loss     float64
	Detail   string
}

// DiagnoseCells 外部包入口：基于自定义矩阵单元格运行全矩阵交叉反证诊断。
func DiagnoseCells(in []MatrixCellInput) MatrixDiagnosis {
	cells := make([]meshCell, len(in))
	for i, c := range in {
		cells[i] = meshCell{
			FromIP:   c.FromIP,
			FromName: c.FromName,
			ToIP:     c.ToIP,
			ToName:   c.ToName,
			OK:       c.OK,
			Delay:    c.Delay,
			Loss:     c.Loss,
			Detail:   c.Detail,
		}
	}
	return DiagnoseMatrix(cells, nil)
}

// DiagnoseMatrix 使用「全矩阵交叉反证 + 迭代集合覆盖（Iterative Weighted Peeling）」
// 从全网探测矩阵中精准识别出真正的故障点（单点双向/出向/入向、多点并发、孤立双向/单向链路）。
// focus 为 nil 时分析矩阵内全部异常格；非 nil 时仅解释 focus 集合里的异常格（但对照统计仍基于完整矩阵）。
func DiagnoseMatrix(cells []meshCell, focus map[string]bool) MatrixDiagnosis {
	nowStr := time.Now().Format("2006-01-02 15:04:05")
	inFocus := func(c meshCell) bool {
		return !c.OK && (focus == nil || focus[c.FromIP+"|"+c.ToIP])
	}

	type nodeStats struct {
		key, ip, label string
		outOK, outBad  int
		inOK, inBad    int
	}
	nodes := map[string]*nodeStats{}
	ensure := func(ip, name string) *nodeStats {
		k := endKey(ip, name)
		n := nodes[k]
		if n == nil {
			n = &nodeStats{key: k, ip: ip, label: endLabel(ip, name)}
			nodes[k] = n
		}
		if name != "" {
			n.label = name
		}
		if ip != "" && n.ip == "" {
			n.ip = ip
		}
		return n
	}

	// 建立有向格查找表，用于检查反向格是否正常
	cellOKMap := make(map[string]bool, len(cells))
	cellExists := make(map[string]bool, len(cells))
	var focusBad []meshCell
	var badLinks []MatrixBadLink

	for _, c := range cells {
		a := ensure(c.FromIP, c.FromName)
		b := ensure(c.ToIP, c.ToName)
		dirKey := a.key + "->" + b.key
		cellExists[dirKey] = true
		cellOKMap[dirKey] = c.OK
		if c.OK {
			a.outOK++
			b.inOK++
			continue
		}
		a.outBad++
		b.inBad++
		if inFocus(c) {
			focusBad = append(focusBad, c)
			badLinks = append(badLinks, MatrixBadLink{
				FromIP: c.FromIP, FromName: a.label, ToIP: c.ToIP, ToName: b.label,
				Delay: c.Delay, Loss: c.Loss, Detail: c.Detail,
			})
		}
	}

	diag := MatrixDiagnosis{
		TotalCells:  len(cells),
		BadCells:    len(focusBad),
		Suspects:    []MatrixSuspect{},
		BadLinks:    badLinks,
		GeneratedAt: nowStr,
	}

	if len(focusBad) == 0 {
		diag.Status = "healthy"
		diag.Headline = "无异常点对"
		diag.Summary = "矩阵内没有超阈值的方向。"
		return diag
	}
	diag.Status = "incident"

	// 节点清白度：除某个指定对端外，节点在全矩阵其余方向的健康比例 (0~1)
	peerInnocence := func(nodeKey, exceptKey string) float64 {
		okN, totalN := 0, 0
		for _, c := range cells {
			ak, bk := endKey(c.FromIP, c.FromName), endKey(c.ToIP, c.ToName)
			if (ak == nodeKey && bk != exceptKey) || (bk == nodeKey && ak != exceptKey) {
				totalN++
				if c.OK {
					okN++
				}
			}
		}
		if totalN == 0 {
			return 0.5
		}
		return float64(okN) / float64(totalN)
	}

	// 迭代剥离：每次找出最具支配力与矩阵反证支撑的根因节点（双向 / 出向 / 入向）
	rem := make([]bool, len(focusBad))
	for i := range rem {
		rem[i] = true
	}
	remCount := len(focusBad)
	pickedNodes := map[string]bool{}
	var suspects []MatrixSuspect
	var rootNodes []string

	const maxNodeSuspects = 5
	for iter := 0; iter < maxNodeSuspects && remCount >= 2; iter++ {
		type candidate struct {
			nodeKey   string
			kind      string // node_both | node_out | node_in
			indices   []int
			peers     map[string]bool
			score     float64
			avgInn    float64
			revOKCnt  int
			outCnt    int
			inCnt     int
		}

		// 按节点收集当前残余异常格的出向与入向列表
		outIdx := map[string][]int{}
		inIdx := map[string][]int{}
		for i, active := range rem {
			if !active {
				continue
			}
			c := focusBad[i]
			ak := endKey(c.FromIP, c.FromName)
			bk := endKey(c.ToIP, c.ToName)
			outIdx[ak] = append(outIdx[ak], i)
			inIdx[bk] = append(inIdx[bk], i)
		}

		var best *candidate
		consider := func(cand *candidate) {
			if cand == nil {
				return
			}
			if best == nil || cand.score > best.score+1e-6 ||
				(math.Abs(cand.score-best.score) <= 1e-6 && len(cand.indices) > len(best.indices)) ||
				(math.Abs(cand.score-best.score) <= 1e-6 && len(cand.indices) == len(best.indices) && nodes[cand.nodeKey].label < nodes[best.nodeKey].label) {
				best = cand
			}
		}

		for nk, n := range nodes {
			if pickedNodes[nk] {
				continue
			}
			oList := outIdx[nk]
			iList := inIdx[nk]
			if len(oList)+len(iList) < 2 {
				continue
			}

			// 评估 1: node_both（行+列同时异常）
			if len(oList) > 0 && len(iList) > 0 {
				allIdx := make([]int, 0, len(oList)+len(iList))
				allIdx = append(allIdx, oList...)
				allIdx = append(allIdx, iList...)
				peers := map[string]bool{}
				innSum := 0.0
				for _, idx := range allIdx {
					c := focusBad[idx]
					ak, bk := endKey(c.FromIP, c.FromName), endKey(c.ToIP, c.ToName)
					pk := bk
					if bk == nk {
						pk = ak
					}
					peers[pk] = true
					innSum += peerInnocence(pk, nk)
				}
				avgInn := innSum / float64(len(allIdx))
				// 至少涉及 2 个不同对端且总格数 >= 3（避免单个双向点对被误判成单节点）
				if len(peers) >= 3 || (len(peers) == 2 && len(allIdx) >= 3 && avgInn >= 0.70) {
					// 节点全矩阵总异常度加权，倾向优先选整行整列更红的真根因
					matrixRate := float64(n.outBad+n.inBad) / float64(maxInt(1, n.outOK+n.outBad+n.inOK+n.inBad))
					sc := float64(len(allIdx))*(1.0+0.6*avgInn) + float64(len(peers))*0.8 + matrixRate*2.0
					consider(&candidate{
						nodeKey: nk, kind: "node_both", indices: allIdx, peers: peers,
						score: sc, avgInn: avgInn, outCnt: len(oList), inCnt: len(iList),
					})
				}
			}

			// 评估 2: node_out（出向集中异常：该节点到多个目标均异常，且目标本身对其他节点基本健康）
			if len(oList) >= 2 {
				peers := map[string]bool{}
				innSum := 0.0
				revOK := 0
				for _, idx := range oList {
					c := focusBad[idx]
					bk := endKey(c.ToIP, c.ToName)
					peers[bk] = true
					innSum += peerInnocence(bk, nk)
					revKey := bk + "->" + nk
					if cellExists[revKey] && cellOKMap[revKey] {
						revOK++
					}
				}
				avgInn := innSum / float64(len(oList))
				// 2 个对端要求强反证（目标到别处几乎全健康，且反向大多正常或本节点入向正常）；>=3 个对端直接成立
				if len(peers) >= 3 || (len(peers) == 2 && avgInn >= 0.80 && (revOK >= 1 || n.inBad == 0)) {
					// 若同时具备较强双向异常则留给 node_both，避免把双向故障拆成出向
					if !(len(iList) >= 2 && len(oList) >= 2) {
						outRate := float64(n.outBad) / float64(maxInt(1, n.outOK+n.outBad))
						sc := float64(len(oList))*(1.0+0.65*avgInn) + float64(len(peers))*0.75 + float64(revOK)*0.35 + outRate*1.5
						consider(&candidate{
							nodeKey: nk, kind: "node_out", indices: oList, peers: peers,
							score: sc, avgInn: avgInn, revOKCnt: revOK, outCnt: len(oList),
						})
					}
				}
			}

			// 评估 3: node_in（入向集中异常：多个源节点去往该节点均异常，且源节点去别处基本健康）
			if len(iList) >= 2 {
				peers := map[string]bool{}
				innSum := 0.0
				revOK := 0
				for _, idx := range iList {
					c := focusBad[idx]
					ak := endKey(c.FromIP, c.FromName)
					peers[ak] = true
					innSum += peerInnocence(ak, nk)
					revKey := nk + "->" + ak
					if cellExists[revKey] && cellOKMap[revKey] {
						revOK++
					}
				}
				avgInn := innSum / float64(len(iList))
				if len(peers) >= 3 || (len(peers) == 2 && avgInn >= 0.80 && (revOK >= 1 || n.outBad == 0)) {
					if !(len(iList) >= 2 && len(oList) >= 2) {
						inRate := float64(n.inBad) / float64(maxInt(1, n.inOK+n.inBad))
						sc := float64(len(iList))*(1.0+0.65*avgInn) + float64(len(peers))*0.75 + float64(revOK)*0.35 + inRate*1.5
						consider(&candidate{
							nodeKey: nk, kind: "node_in", indices: iList, peers: peers,
							score: sc, avgInn: avgInn, revOKCnt: revOK, inCnt: len(iList),
						})
					}
				}
			}
		}

		if best == nil {
			break
		}

		n := nodes[best.nodeKey]
		pickedNodes[best.nodeKey] = true
		rootID := n.ip
		if rootID == "" {
			rootID = n.label
		}
		rootNodes = append(rootNodes, rootID)

		var coveredKeys []string
		maxLoss, maxDelay := 0.0, 0.0
		for _, idx := range best.indices {
			rem[idx] = false
			remCount--
			c := focusBad[idx]
			coveredKeys = append(coveredKeys, c.FromIP+"|"+c.ToIP)
			if c.Loss > maxLoss {
				maxLoss = c.Loss
			}
			if c.Delay > maxDelay {
				maxDelay = c.Delay
			}
		}
		sort.Strings(coveredKeys)

		conf := calcNodeConfidence(best.kind, len(best.peers), len(best.indices), best.avgInn, best.revOKCnt, n.outOK, n.outBad, n.inOK, n.inBad)
		kindLabel := suspectKindLabel(best.kind)
		evText := buildNodeEvidence(best.kind, n.label, n.outOK, n.outBad, n.inOK, n.inBad, len(best.peers), best.avgInn, best.revOKCnt)
		suspects = append(suspects, MatrixSuspect{
			Kind:       best.kind,
			KindLabel:  kindLabel,
			Node:       n.label,
			IP:         n.ip,
			Confidence: conf,
			Covered:    len(best.indices),
			Peers:      len(best.peers),
			RowOK:      n.outOK,
			RowBad:     n.outBad,
			ColOK:      n.inOK,
			ColBad:     n.inBad,
			MaxLoss:    maxLoss,
			MaxDelay:   maxDelay,
			Evidence:   evText,
			Cells:      coveredKeys,
		})
	}

	// 残余异常格按无序点对收口（双向孤立链路 / 单向孤立链路）
	type remPair struct {
		aKey, bKey   string
		aIP, bIP     string
		aName, bName string
		abBad, baBad bool
		abOK, baOK   bool
		maxLoss      float64
		maxDelay     float64
		cells        []string
	}
	pairMap := map[string]*remPair{}
	var pairOrder []string
	for i, active := range rem {
		if !active {
			continue
		}
		c := focusBad[i]
		ak, bk := endKey(c.FromIP, c.FromName), endKey(c.ToIP, c.ToName)
		lo, hi := ak, bk
		loIP, hiIP := c.FromIP, c.ToIP
		loName, hiName := endLabel(c.FromIP, c.FromName), endLabel(c.ToIP, c.ToName)
		fwd := true
		if hi < lo {
			lo, hi = hi, lo
			loIP, hiIP = hiIP, loIP
			loName, hiName = hiName, loName
			fwd = false
		}
		pk := lo + "|" + hi
		p := pairMap[pk]
		if p == nil {
			p = &remPair{
				aKey: lo, bKey: hi, aIP: loIP, bIP: hiIP, aName: loName, bName: hiName,
				abOK: cellExists[lo+"->"+hi] && cellOKMap[lo+"->"+hi],
				baOK: cellExists[hi+"->"+lo] && cellOKMap[hi+"->"+lo],
			}
			pairMap[pk] = p
			pairOrder = append(pairOrder, pk)
		}
		if fwd {
			p.abBad = true
		} else {
			p.baBad = true
		}
		if c.Loss > p.maxLoss {
			p.maxLoss = c.Loss
		}
		if c.Delay > p.maxDelay {
			p.maxDelay = c.Delay
		}
		p.cells = append(p.cells, c.FromIP+"|"+c.ToIP)
	}
	sort.Strings(pairOrder)

	for _, pk := range pairOrder {
		p := pairMap[pk]
		sort.Strings(p.cells)
		innA := peerInnocence(p.aKey, p.bKey)
		innB := peerInnocence(p.bKey, p.aKey)
		avgInn := (innA + innB) / 2.0
		if p.abBad && p.baBad {
			conf := clampInt(int(math.Round(65+33*avgInn)), 60, 98)
			evText := rowColText(cells, p.aKey, p.bKey, p.aName) + "；" + rowColText(cells, p.bKey, p.aKey, p.bName)
			na, nb := nodes[p.aKey], nodes[p.bKey]
			suspects = append(suspects, MatrixSuspect{
				Kind: "link_bi", KindLabel: suspectKindLabel("link_bi"),
				Node: p.aName, IP: p.aIP, Peer: p.bName, PeerIP: p.bIP,
				Confidence: conf, Covered: len(p.cells), Peers: 1,
				RowOK: na.outOK, RowBad: na.outBad, ColOK: nb.inOK, ColBad: nb.inBad,
				MaxLoss: p.maxLoss, MaxDelay: p.maxDelay, Evidence: evText, Cells: p.cells,
			})
		} else {
			fromKey, toKey := p.aKey, p.bKey
			fromIP, toIP := p.aIP, p.bIP
			fromName, toName := p.aName, p.bName
			revOK := p.baOK
			if p.baBad {
				fromKey, toKey = p.bKey, p.aKey
				fromIP, toIP = p.bIP, p.aIP
				fromName, toName = p.bName, p.aName
				revOK = p.abOK
			}
			baseConf := 62.0
			if revOK {
				baseConf += 8.0
			}
			conf := clampInt(int(math.Round(baseConf+26*avgInn)), 58, 96)
			evText := rowColText(cells, fromKey, toKey, fromName) + "；" + rowColText(cells, toKey, fromKey, toName)
			na, nb := nodes[fromKey], nodes[toKey]
			suspects = append(suspects, MatrixSuspect{
				Kind: "link_uni", KindLabel: suspectKindLabel("link_uni"),
				Node: fromName, IP: fromIP, Peer: toName, PeerIP: toIP,
				Confidence: conf, Covered: len(p.cells), Peers: 1,
				RowOK: na.outOK, RowBad: na.outBad, ColOK: nb.inOK, ColBad: nb.inBad,
				MaxLoss: p.maxLoss, MaxDelay: p.maxDelay, Evidence: evText, Cells: p.cells,
			})
		}
	}

	diag.Suspects = suspects
	diag.RootNodes = rootNodes
	diag.Headline, diag.Summary = summarizeDiagnosis(suspects, len(focusBad))
	return diag
}

func suspectKindLabel(kind string) string {
	switch kind {
	case "node_both":
		return "节点双向异常"
	case "node_out":
		return "节点出向异常"
	case "node_in":
		return "节点入向异常"
	case "link_bi":
		return "双向链路异常"
	case "link_uni":
		return "单向链路异常"
	default:
		return "异常"
	}
}

func calcNodeConfidence(kind string, peers, covered int, avgInn float64, revOK, outOK, outBad, inOK, inBad int) int {
	base := 70.0
	if peers >= 5 {
		base += 14
	} else if peers >= 3 {
		base += 9
	} else {
		base += 3
	}
	base += 14.0 * avgInn
	switch kind {
	case "node_both":
		if outBad >= 2 && inBad >= 2 {
			base += 4
		}
	case "node_out":
		if inBad == 0 || revOK >= covered {
			base += 5
		}
	case "node_in":
		if outBad == 0 || revOK >= covered {
			base += 5
		}
	}
	return clampInt(int(math.Round(base)), 65, 99)
}

func buildNodeEvidence(kind, label string, outOK, outBad, inOK, inBad, peers int, avgInn float64, revOK int) string {
	base := "行 " + label + " " + countText(outOK, outBad) + "；列 " + label + " " + countText(inOK, inBad)
	innPct := int(math.Round(avgInn * 100))
	switch kind {
	case "node_out":
		extra := fmt.Sprintf("；涉及 %d 个目标（其余方向 %d%% 正常", peers, innPct)
		if revOK > 0 {
			extra += fmt.Sprintf("，其中 %d 条反向正常", revOK)
		}
		return base + extra + "）"
	case "node_in":
		extra := fmt.Sprintf("；涉及 %d 个源站（其余方向 %d%% 正常", peers, innPct)
		if revOK > 0 {
			extra += fmt.Sprintf("，其中 %d 条反向正常", revOK)
		}
		return base + extra + "）"
	default:
		if outOK+inOK > 0 {
			return fmt.Sprintf("%s；影响 %d 个对端（对端其余方向 %d%% 正常）", base, peers, innPct)
		}
		return base
	}
}

func suspectShortTitle(s MatrixSuspect) string {
	switch s.Kind {
	case "node_both":
		return "节点 " + s.Node
	case "node_out":
		return "节点 " + s.Node + "（出向）"
	case "node_in":
		return "节点 " + s.Node + "（入向）"
	case "link_bi":
		return s.Node + " ↔ " + s.Peer
	case "link_uni":
		return s.Node + " → " + s.Peer
	default:
		return s.Node
	}
}

func summarizeDiagnosis(suspects []MatrixSuspect, totalBad int) (headline, summary string) {
	if len(suspects) == 0 {
		return "无异常点对", "矩阵内没有超阈值的方向。"
	}
	// 单一故障点：保持极致清爽的标题与精准佐证
	if len(suspects) == 1 {
		s := suspects[0]
		hl := suspectShortTitle(s)
		sum := s.Evidence
		if !strings.HasSuffix(sum, "。") {
			sum += "。"
		}
		return hl, sum
	}

	// 多故障点：按节点优先、点对次之展示，标题绝不再糊 20 条链路
	var nodeSuspects, linkSuspects []MatrixSuspect
	for _, s := range suspects {
		if strings.HasPrefix(s.Kind, "node_") {
			nodeSuspects = append(nodeSuspects, s)
		} else {
			linkSuspects = append(linkSuspects, s)
		}
	}

	var headParts []string
	const maxHeadItems = 3
	if len(nodeSuspects) > 0 {
		for i, s := range nodeSuspects {
			if i >= maxHeadItems {
				headParts = append(headParts, fmt.Sprintf("等 %d 个节点", len(nodeSuspects)))
				break
			}
			tag := s.Node
			if s.Kind == "node_out" {
				tag += "(出向)"
			} else if s.Kind == "node_in" {
				tag += "(入向)"
			}
			headParts = append(headParts, tag)
		}
		headline = "节点 " + strings.Join(headParts, "、")
		if len(linkSuspects) > 0 {
			headline += fmt.Sprintf(" + %d 条链路", len(linkSuspects))
		}
	} else {
		for i, s := range linkSuspects {
			if i >= maxHeadItems {
				headParts = append(headParts, fmt.Sprintf("等 %d 条链路", len(linkSuspects)))
				break
			}
			headParts = append(headParts, suspectShortTitle(s))
		}
		headline = strings.Join(headParts, "；")
	}

	var sumParts []string
	for i, s := range suspects {
		if i >= 5 {
			sumParts = append(sumParts, fmt.Sprintf("其余 %d 处异常见告警明细", len(suspects)-i))
			break
		}
		sumParts = append(sumParts, fmt.Sprintf("%s（%s·置信度%d%%·覆盖%d条）：%s",
			suspectShortTitle(s), s.KindLabel, s.Confidence, s.Covered, s.Evidence))
	}
	summary = fmt.Sprintf("矩阵共定位 %d 处故障点（覆盖 %d 条异常链路）：%s。",
		len(suspects), totalBad, strings.Join(sumParts, "；"))
	return headline, summary
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// badLinesForDiagnosis 按诊断出的故障点生成最具信息量的实测明细（每处代表性链路优先，最多 8 条）
func badLinesForDiagnosis(cells []meshCell, diag MatrixDiagnosis, inFocus func(meshCell) bool) []string {
	// 单孤立点对时保留双向实测对照（含正常反向格，便于一眼看出单向/双向）
	if len(diag.Suspects) == 1 && (diag.Suspects[0].Kind == "link_bi" || diag.Suspects[0].Kind == "link_uni") {
		s := diag.Suspects[0]
		a := endKey(s.IP, s.Node)
		b := endKey(s.PeerIP, s.Peer)
		return pairDirectionLines(cells, a, b)
	}
	var lines []string
	seen := map[string]bool{}
	for _, c := range cells {
		if !inFocus(c) {
			continue
		}
		ln := cellLine(c)
		if !seen[ln] {
			seen[ln] = true
			lines = append(lines, ln)
		}
	}
	sort.Strings(lines)
	const maxLines = 8
	if len(lines) > maxLines {
		extra := len(lines) - maxLines
		lines = append(lines[:maxLines], "其余 "+strconv.Itoa(extra)+" 条见告警记录")
	}
	return lines
}
