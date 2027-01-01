package funcs

import (
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/cihub/seelog"
	"github.com/zenlenet/pingmesh/src/g"
)

// clusterPeerInfo 主候选节点对外暴露的轻量集群信息(/api/clusterinfo.json)
type clusterPeerInfo struct {
	Endpoint  string `json:"-"`
	Addr      string `json:"addr"`
	Name      string `json:"name"`
	Epoch     int64  `json:"epoch"`
	EpochTime string `json:"epochtime"`
	EpochBy   string `json:"epochby"`
	Mode      string `json:"mode"`
	Acting    bool   `json:"acting"`
	UserRev   int64  `json:"userrev"`  // 用户数据版本(账户密码随主同步的 LWW 依据)
	AlertRev  int64  `json:"alertrev"` // 主节点告警事件与全局屏蔽状态版本
	Commit    string `json:"commit"`   // 构建提交哈希(便于集群视图识别版本漂移)
	// Legacy: 节点 HTTP 可达但不支持集群接口(旧版本二进制/未互信),
	// 滚动升级期间视为"在线但不参与容灾", 避免误判离线触发接管。
	Legacy bool `json:"-"`
}

// probeClusterInfo 拉取某候选节点的集群信息(带 HMAC 签名, 短超时)。
// 返回值 ok 表示节点 HTTP 可达; 旧版本节点(404/鉴权失败/响应不可解析)
// 标记 Legacy=true, 不作为配置同步源, 但参与"在线"判定。
func probeClusterInfo(endpoint string, timeout time.Duration) (clusterPeerInfo, bool) {
	info := clusterPeerInfo{Endpoint: endpoint}
	url := "http://" + endpoint + "/api/clusterinfo.json"
	client := g.NewPeerClient(timeout)
	resp, err := client.Get(g.SignURL(url, g.GetPassword()))
	if err != nil {
		return info, false
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
	if resp.StatusCode != 200 {
		info.Legacy = true
		return info, true
	}
	if err := json.Unmarshal(body, &info); err != nil {
		info.Legacy = true
		return info, true
	}
	info.Endpoint = endpoint
	return info, true
}

// ClusterSync 周期性集群容灾同步(每分钟由 cron 触发):
//  1. 探测所有"其他"主候选节点的纪元与可达性
//  2. 选出代理主节点(优先级最高且可达者), 仅用于展示与运维指引
//  3. 采用 LWW: 从纪元最新的可达候选采纳配置, 实现全网收敛与主挂自动接管
//
// takeoverStreak 备选节点连续判定应接管的轮数(仅 ClusterSync 单协程读写)
var takeoverStreak int

func ClusterSync() {
	candidates := g.MasterList()
	// 拆出"其他"候选(排除自己)
	others := make([]string, 0, len(candidates))
	for _, ep := range candidates {
		if !g.IsSelfEndpoint(ep) {
			others = append(others, ep)
		}
	}
	// 无候选且非 cloud 模式: 单机独立运行, 本节点即权威主节点
	g.CfgLock.RLock()
	modeType := g.Cfg.Mode["Type"]
	modeEndpoint := g.Cfg.Mode["Endpoint"]
	g.CfgLock.RUnlock()
	if len(others) == 0 {
		if modeType == "cloud" && modeEndpoint != "" {
			// cloud 模式但候选列表只有自己(配置尚未带 Master 列表): 退回原始 Endpoint 同步
			syncFromEndpoint(modeEndpoint)
		}
		// 选主模式下由 QuorumTick 裁决; 只有没有其他投票节点的单机才能直接当主
		if !g.QuorumEnabled() || len(g.VoterList()) <= 1 {
			g.SetActingMaster(true)
		}
		return
	}

	// 并发探测其他候选(限流, 避免大集群瞬时压力)
	infos := probeAll(others, 4*time.Second)

	// 选举代理主节点:
	//   - Quorum 模式(默认): 由 QuorumTick() 按法定多数任期租约唯一裁决 SetActingMaster, 避免分区双主脑裂;
	//   - Legacy 模式(PINGMESH_ELECTION_MODE=legacy): 保留旧优先级主备逻辑(便于回归对比与紧急回退)。
	acting := ""
	selfActing := g.IsActingMaster()
	if g.QuorumEnabled() {
		es := g.GetElectionSnapshot()
		if es.Leader != "" {
			acting = es.Leader
		}
		selfActing = g.IsActingMaster()
	} else {
		for _, ep := range candidates {
			if g.IsSelfEndpoint(ep) {
				acting = ep
				break
			}
			if _, ok := infos[ep]; ok {
				acting = ep
				break
			}
		}
		selfActing = acting == "" || g.IsSelfEndpoint(acting)
		// 防抖: 备选节点要连续 2 轮都探测不到更高优先级的主节点才接管, 单次探测超时不切主
		// (切主后新主节点没有告警状态, 会把进行中的故障全部重发一遍)。优先级最高的节点自身立即生效。
		if selfActing && !g.IsActingMaster() && len(candidates) > 0 && !g.IsSelfEndpoint(candidates[0]) {
			takeoverStreak++
			if takeoverStreak < 2 {
				selfActing = false
			}
		} else if !selfActing {
			takeoverStreak = 0
		}
		g.SetActingMaster(selfActing)
		g.SetElectionMeta("legacy", len(candidates)/2+1, len(infos)+1)
	}

	// LWW: 在可达候选中挑选最新配置源(旧版本节点无纪元概念, 不作为同步源)
	local := g.LocalVersion()
	bestEp := ""
	best := local
	for ep, info := range infos {
		if info.Legacy {
			continue
		}
		v := g.CfgVersion{Epoch: info.Epoch, Time: info.EpochTime, By: info.EpochBy}
		if g.Fresher(v, best) {
			best = v
			bestEp = ep
		}
	}
	if bestEp != "" {
		seelog.Info("[func:ClusterSync] adopting fresher config from ", bestEp,
			" (epoch ", best.Epoch, " > local ", local.Epoch, ")")
		syncFromEndpoint("http://" + bestEp + "/api/config.json")
	} else if modeType == "cloud" {
		// Agent 在 MasterAuto 下会探测大量节点; 高负载时互探可能全部超时,
		// 导致 LWW 选不出同步源。此时仍向 Mode.Endpoint(主节点) 兜底拉取。
		tryCloudEndpointSync(local)
	} else if selfActing {
		seelog.Debug("[func:ClusterSync] self is acting master, config is authoritative (epoch ", local.Epoch, ")")
	} else {
		seelog.Debug("[func:ClusterSync] following acting master ", acting, ", local config up to date (epoch ", local.Epoch, ")")
	}

	// 用户账户随主同步(LWW): 可达候选中用户版本最高者胜出,
	// 主节点改密码/增删用户后, 全部 Agent 在下一周期跟随生效。
	localURev := g.UserRev()
	bestURev, bestUEp := localURev, ""
	for ep, info := range infos {
		if info.Legacy {
			continue
		}
		if info.UserRev > bestURev {
			bestURev = info.UserRev
			bestUEp = ep
		}
	}
	if bestUEp != "" {
		seelog.Info("[func:ClusterSync] adopting newer user table from ", bestUEp,
			" (rev ", bestURev, " > local ", localURev, ")")
		SyncUsersFrom(bestUEp, false)
	}
	// 同步告警事件与全局屏蔽：主备控制节点之间保持热备一致，切主后不丢未恢复事件与屏蔽规则
	if !selfActing && acting != "" {
		if info, ok := infos[acting]; ok && !info.Legacy {
			// 主节点 alertrev 变更、或备机刚启动尚未拉取过时同步一次
			if info.AlertRev != AlertStateRev() || !alertStateSynced {
				if err := SyncAlertStateFrom(acting); err == nil {
					alertStateSynced = true
				}
			}
		}
	}
}

var alertStateSynced bool

// SyncAlertStateFrom 从代理主节点加密拉取报警事件与全局屏蔽，供备机无缝容灾接管。
func SyncAlertStateFrom(endpoint string) error {
	u := "http://" + endpoint + "/api/cluster/alertstate.json"
	client := g.NewPeerClient(6 * time.Second)
	pwd := g.GetPassword()
	resp, err := client.Get(g.SignURL(u, pwd))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return errors.New("alertstate sync: status " + strconv.Itoa(resp.StatusCode))
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if !g.IsEncryptedPayload(body) {
		return errors.New("alertstate sync: payload not encrypted")
	}
	plain, err := g.DecryptPayload(body, pwd)
	if err != nil {
		return err
	}
	var payload AlertStatePayload
	if err := json.Unmarshal(plain, &payload); err != nil {
		return err
	}
	if err := ApplyAlertState(payload); err != nil {
		seelog.Error("[func:SyncAlertStateFrom] apply failed: ", err)
		return err
	}
	seelog.Debug("[func:SyncAlertStateFrom] synced alert state from ", endpoint, " (events=", len(payload.Events), ", mutes=", len(payload.Mutes), ", rev=", payload.Rev, ")")
	return nil
}

// SyncUsersFrom 从指定节点拉取完整用户表(签名请求 + AES-256-GCM 加密传输)。
// force=true 时无视版本号直接采纳(节点初次 join 时以主节点为准)。
func SyncUsersFrom(endpoint string, force bool) error {
	url := "http://" + endpoint + "/api/users.json"
	client := g.NewPeerClient(6 * time.Second)
	pwd := g.GetPassword()
	resp, err := client.Get(g.SignURL(url, pwd))
	if err != nil {
		seelog.Error("[func:SyncUsersFrom] pull users from ", endpoint, " failed: ", g.RedactURLError(err))
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode != 200 {
		seelog.Error("[func:SyncUsersFrom] ", endpoint, " returned HTTP ", resp.StatusCode)
		return errors.New("users sync: unexpected status")
	}
	// 用户哈希属敏感数据: 仅接受加密载荷
	if !g.IsEncryptedPayload(body) {
		seelog.Error("[func:SyncUsersFrom] ", endpoint, " returned non-encrypted payload, reject")
		return errors.New("users sync: payload not encrypted")
	}
	plain, err := g.DecryptPayload(body, pwd)
	if err != nil {
		seelog.Error("[func:SyncUsersFrom] decrypt failed (token mismatch?): ", err)
		return err
	}
	var out struct {
		Rev   int64        `json:"rev"`
		Users []g.UserFull `json:"users"`
	}
	if err := json.Unmarshal(plain, &out); err != nil {
		return err
	}
	if !force && out.Rev <= g.UserRev() {
		return nil
	}
	if force && out.Rev < 1 {
		out.Rev = 1
	}
	return g.ReplaceUsers(out.Users, out.Rev)
}

// probeAll 并发探测候选节点, 返回可达者的信息(endpoint -> info)
func probeAll(eps []string, timeout time.Duration) map[string]clusterPeerInfo {
	out := map[string]clusterPeerInfo{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	sem := make(chan struct{}, 16)
	for _, ep := range eps {
		wg.Add(1)
		sem <- struct{}{}
		go func(endpoint string) {
			defer func() { <-sem; wg.Done() }()
			if info, ok := probeClusterInfo(endpoint, timeout); ok {
				mu.Lock()
				out[endpoint] = info
				mu.Unlock()
			}
		}(ep)
	}
	wg.Wait()
	return out
}

// tryCloudEndpointSync cloud Agent 向主 Endpoint 兜底同步(仅当远端纪元更新)
func tryCloudEndpointSync(local g.CfgVersion) {
	if g.Cfg.Mode == nil {
		return
	}
	ep := strings.TrimSpace(g.Cfg.Mode["Endpoint"])
	if ep == "" {
		return
	}
	hostport := cloudEndpointHostPort(ep)
	if hostport == "" || g.IsSelfEndpoint(hostport) {
		return
	}
	info, ok := probeClusterInfo(hostport, 4*time.Second)
	if !ok {
		seelog.Info("[func:ClusterSync] cloud endpoint ", hostport, " unreachable, skip fallback sync")
		return
	}
	if info.Legacy {
		seelog.Info("[func:ClusterSync] cloud endpoint ", hostport, " legacy/unauthorized, skip fallback sync")
		return
	}
	remote := g.CfgVersion{Epoch: info.Epoch, Time: info.EpochTime, By: info.EpochBy}
	if !g.Fresher(remote, local) {
		return
	}
	seelog.Info("[func:ClusterSync] fallback sync from cloud endpoint ", ep,
		" (epoch ", remote.Epoch, " > local ", local.Epoch, ")")
	syncFromEndpoint(ep)
}

func cloudEndpointHostPort(endpoint string) string {
	endpoint = strings.TrimSpace(endpoint)
	if endpoint == "" {
		return ""
	}
	if strings.HasPrefix(endpoint, "http://") || strings.HasPrefix(endpoint, "https://") {
		if u, err := url.Parse(endpoint); err == nil && u.Host != "" {
			return u.Host
		}
	}
	if i := strings.Index(endpoint, "/"); i >= 0 {
		endpoint = endpoint[:i]
	}
	return endpoint
}

// syncFromEndpoint 从指定 /api/config.json 拉取并落盘配置(沿用加密同步通道)
func syncFromEndpoint(endpoint string) {
	endpoint = strings.TrimSpace(endpoint)
	if endpoint == "" {
		return
	}
	if _, err := g.SaveCloudConfig(endpoint); err != nil {
		seelog.Error("[func:syncFromEndpoint] pull config from ", endpoint, " failed: ", g.RedactURLError(err))
		return
	}
	if err := g.SaveConfig(); err != nil {
		seelog.Error("[func:syncFromEndpoint] save synced config failed: ", err)
		return
	}
	seelog.Info("[func:syncFromEndpoint] config synced from ", endpoint)
}

// StartCloudMonitor 兼容旧入口: 统一走集群容灾同步
func StartCloudMonitor() {
	ClusterSync()
}

// nodeDisplayName 展示名以节点表为准。启动参数 -name 和节点自报的名字只在表里还没有名字时兜底，
// 避免部署简称（hkg1、sin1-sg2）盖掉已经配好的正式名称。
func nodeDisplayName(tableName, reported string) string {
	if name := strings.TrimSpace(tableName); name != "" {
		return name
	}
	return strings.TrimSpace(reported)
}

// ClusterNode 集群状态视图中的单个节点(供界面渲染容灾态势)
type ClusterNode struct {
	Endpoint  string `json:"endpoint"`
	Addr      string `json:"addr"`
	Name      string `json:"name"`
	Epoch     int64  `json:"epoch"`
	EpochTime string `json:"epochtime"`
	Mode      string `json:"mode"`
	Commit    string `json:"commit"`
	Online    bool   `json:"online"`
	Self      bool   `json:"self"`
	Acting    bool   `json:"acting"`    // 该节点自报为代理主节点
	Candidate bool   `json:"candidate"` // 是否为主候选
	Priority  int    `json:"priority"`  // 候选优先级(越小越高), -1 表示非候选
	Legacy    bool   `json:"legacy"`    // 在线但运行旧版本(不支持集群接口), 升级后消失
}

// ClusterStatus 聚合全集群容灾态势: 本节点 + 所有主候选/ mesh 节点的可达性与纪元。
// 供「集群容灾」页面展示当前主节点、备选、各节点在线与配置版本是否收敛。
func ClusterStatus() map[string]interface{} {
	candidates := g.MasterList()
	netMap := g.SnapshotNetwork()
	g.CfgLock.RLock()
	cfgPort := g.Cfg.Port
	cfgAddr := g.Cfg.Addr
	cfgName := g.Cfg.Name
	cfgModeType := g.Cfg.Mode["Type"]
	cfgStandbys := g.Cfg.Mode["Standbys"]
	g.CfgLock.RUnlock()

	prio := map[string]int{}
	for i, ep := range candidates {
		if _, ok := prio[ep]; !ok {
			prio[ep] = i
		}
	}
	// 待探测目标 = 候选 ∪ 所有 mesh 节点(去重, 排除自己)
	targetSet := map[string]bool{}
	for _, ep := range candidates {
		if !g.IsSelfEndpoint(ep) {
			targetSet[ep] = true
		}
	}
	for addr, m := range netMap {
		ep := addr + ":" + itoa(cfgPort)
		if m.Pingmesh && !g.IsSelfEndpoint(ep) {
			targetSet[ep] = true
		}
	}
	targets := make([]string, 0, len(targetSet))
	for ep := range targetSet {
		targets = append(targets, ep)
	}
	// 界面查询用较短超时, 保证页面秒级可用(离线节点不拖慢整页)
	infos := probeAll(targets, 2*time.Second)

	nodes := []ClusterNode{}
	// 本节点
	local := g.LocalVersion()
	selfEp := g.SelfEndpoint()
	selfPrio := -1
	if p, ok := prio[selfEp]; ok {
		selfPrio = p
	}
	selfTable := ""
	if m, ok := netMap[cfgAddr]; ok {
		selfTable = m.Name
	}
	nodes = append(nodes, ClusterNode{
		Endpoint: selfEp, Addr: cfgAddr, Name: nodeDisplayName(selfTable, cfgName),
		Epoch: local.Epoch, EpochTime: local.Time, Mode: cfgModeType, Commit: g.BuildCommit,
		Online: true, Self: true, Acting: g.IsActingMaster(),
		Candidate: selfPrio >= 0, Priority: selfPrio,
	})
	// 其他节点
	for _, ep := range targets {
		n := ClusterNode{Endpoint: ep, Online: false, Priority: -1}
		if p, ok := prio[ep]; ok {
			n.Candidate = true
			n.Priority = p
		}
		host := ep
		if i := strings.LastIndex(ep, ":"); i >= 0 {
			host = ep[:i]
		}
		n.Addr = host
		tableName := ""
		if m, ok := netMap[host]; ok {
			tableName = m.Name
		}
		reported := ""
		if info, ok := infos[ep]; ok {
			n.Online = true
			n.Legacy = info.Legacy
			n.Epoch = info.Epoch
			n.EpochTime = info.EpochTime
			n.Mode = info.Mode
			n.Commit = info.Commit
			n.Acting = info.Acting
			reported = info.Name
		}
		n.Name = nodeDisplayName(tableName, reported)
		nodes = append(nodes, n)
	}

	// 推导集群层面的代理主节点: Quorum 模式优先展示当前实际持租约的领导者
	actingEp := ""
	es := g.GetElectionSnapshot()
	if g.QuorumEnabled() {
		for _, n := range nodes {
			if n.Online && n.Acting {
				actingEp = n.Endpoint
				break
			}
		}
		if actingEp == "" && es.Leader != "" {
			actingEp = es.Leader
		}
	}
	if actingEp == "" {
		for _, ep := range candidates {
			if g.IsSelfEndpoint(ep) {
				actingEp = ep
				break
			}
			if _, ok := infos[ep]; ok {
				actingEp = ep
				break
			}
		}
	}
	// 收敛判定: 在线节点纪元是否一致(旧版本节点无纪元概念, 不参与判定)
	maxEpoch := local.Epoch
	converged := true
	first := true
	var firstEpoch int64
	for _, n := range nodes {
		if !n.Online || n.Legacy {
			continue
		}
		if n.Epoch > maxEpoch {
			maxEpoch = n.Epoch
		}
		if first {
			firstEpoch = n.Epoch
			first = false
		} else if n.Epoch != firstEpoch {
			converged = false
		}
	}

	return map[string]interface{}{
		"status":        "true",
		"self":          selfEp,
		"acting":        actingEp,
		"election_mode": es.Mode,
		"term":          es.Term,
		"quorum_size":   es.QuorumSize,
		"quorum_acks":   es.LastAcks,
		"masterauto":    g.MasterAutoEnabled(),
		"primary":       g.MasterEndpoint(),
		"standbys":      cfgStandbys,
		"maxepoch":      maxEpoch,
		"converged":     converged,
		"nodes":         nodes,
	}
}

var (
	syncNowMu      sync.Mutex
	syncNowRunning bool
	syncNowPending bool
)

// TriggerSyncNow 供 Push-on-Write 收到通知后立即异步触发一次 ClusterSync，
// 内置单飞合流（运行期间再收到多次触发仅补跑一次），防止同步风暴。
func TriggerSyncNow() {
	syncNowMu.Lock()
	if syncNowRunning {
		syncNowPending = true
		syncNowMu.Unlock()
		return
	}
	syncNowRunning = true
	syncNowMu.Unlock()
	go func() {
		for {
			ClusterSync()
			syncNowMu.Lock()
			if !syncNowPending {
				syncNowRunning = false
				syncNowMu.Unlock()
				return
			}
			syncNowPending = false
			syncNowMu.Unlock()
		}
	}()
}

// ClusterPeerEndpoints 返回当前配置中除本机外的全部候选 + Mesh 节点地址。
func ClusterPeerEndpoints() []string {
	candidates := g.MasterList()
	netMap := g.SnapshotNetwork()
	g.CfgLock.RLock()
	cfgPort := g.Cfg.Port
	g.CfgLock.RUnlock()
	seen := map[string]bool{}
	var targets []string
	add := func(ep string) {
		if ep == "" || g.IsSelfEndpoint(ep) || seen[ep] {
			return
		}
		seen[ep] = true
		targets = append(targets, ep)
	}
	for _, ep := range candidates {
		add(ep)
	}
	for addr, m := range netMap {
		if m.Pingmesh && addr != "" {
			add(addr + ":" + itoa(cfgPort))
		}
	}
	return targets
}

// BroadcastSyncNow 配置或策略在主节点变更后立即向所有其他节点推送同步信号，
// 将配置全网收敛耗时从 60s 周期拉取降至 1~2s；周期拉取继续作为兜底。
func BroadcastSyncNow() (okCount int, total int) {
	targets := ClusterPeerEndpoints()
	total = len(targets)
	if total == 0 {
		return 0, 0
	}
	client := g.NewPeerClient(3 * time.Second)
	sem := make(chan struct{}, 8)
	var wg sync.WaitGroup
	var mu sync.Mutex
	for _, ep := range targets {
		wg.Add(1)
		sem <- struct{}{}
		go func(endpoint string) {
			defer wg.Done()
			defer func() { <-sem }()
			u := g.SignURL("http://"+endpoint+"/api/cluster/sync-now.json", g.GetPassword())
			resp, err := client.Post(u, "application/x-www-form-urlencoded", nil)
			if err != nil {
				return
			}
			io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			if resp.StatusCode == 200 {
				mu.Lock()
				okCount++
				mu.Unlock()
			}
		}(ep)
	}
	wg.Wait()
	seelog.Infof("[func:BroadcastSyncNow] notified %d/%d peers to sync immediately", okCount, total)
	return okCount, total
}

func itoa(n int) string { return strconv.Itoa(n) }
