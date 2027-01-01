package g

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Quorum / Raft 风格任期选主状态管理(去脑裂)。
//
// 核心不变量(Safety):
//   1. 每个任期(Term)内每个投票节点最多投出一票(VotedFor 持久化到磁盘, 重启不违背)。
//   2. 只有获得严格过半数(>= floor(N/2)+1)投票的候选者才能成为代理主节点(Acting Master)。
//   3. 任意网络分区中至多只有一个分区能达到法定多数, 因此全集群同一时刻至多 1 个代理主节点。
//   4. 领导者必须周期性续约租约; 若失去法定多数心跳应答, 租约到期后立即主动退位。
//
// 角色分离(兼容 MasterAuto=false 时的多 Agent 集群):
//   - Candidates = MasterList()(具备当选主节点资格的候选者, 按优先级排序)
//   - Voters     = MasterList() ∪ 全部 Pingmesh 节点(参与投票与租约见证的法定集合)

type ElectionPersist struct {
	Term     uint64 `json:"term"`
	VotedFor string `json:"voted_for"`
}

type VoteRequest struct {
	Term      uint64 `json:"term"`
	Candidate string `json:"candidate"`
	Epoch     int64  `json:"epoch"`
	// PreVote=true 时仅试探能否拿到法定多数, 投票方与候选方均不推进或持久化 Term,
	// 防止被网络隔离的少数派节点持续抬高 Term 并在分区恢复后打断健康领导者(Raft §9.6)。
	PreVote bool `json:"pre_vote,omitempty"`
}

type VoteResponse struct {
	Term    uint64 `json:"term"`
	Granted bool   `json:"granted"`
	Leader  string `json:"leader,omitempty"`
	Reason  string `json:"reason,omitempty"`
}

type HeartbeatRequest struct {
	Term    uint64 `json:"term"`
	Leader  string `json:"leader"`
	Epoch   int64  `json:"epoch"`
	LeaseMs int64  `json:"lease_ms"`
}

type HeartbeatResponse struct {
	Term   uint64 `json:"term"`
	OK     bool   `json:"ok"`
	Epoch  int64  `json:"epoch"`
	Leader string `json:"leader,omitempty"`
}

type ElectionSnapshot struct {
	Term       uint64
	VotedFor   string
	Leader     string
	QuorumSize int
	LastAcks   int
	Mode       string // "quorum" | "legacy" | "standalone"
	LeaseUntil time.Time
}

var (
	electionMu sync.Mutex
	electionSt = ElectionSnapshot{Mode: "quorum"}
)

// QuorumEnabled 是否启用法定多数选主(默认开启; 设 PINGMESH_ELECTION_MODE=legacy 可回退旧逻辑)。
func QuorumEnabled() bool {
	return strings.ToLower(strings.TrimSpace(os.Getenv("PINGMESH_ELECTION_MODE"))) != "legacy"
}

// VoterList 返回参与法定多数投票的有序节点集合(去重):
// MasterList() ∪ 全部具备探测能力的 Pingmesh 节点。
func VoterList() []string {
	candidates := MasterList()
	CfgLock.RLock()
	portStr := strconv.Itoa(Cfg.Port)
	addrs := make([]string, 0, len(Cfg.Network))
	for addr, m := range Cfg.Network {
		if m.Pingmesh && strings.TrimSpace(addr) != "" {
			addrs = append(addrs, strings.TrimSpace(addr))
		}
	}
	CfgLock.RUnlock()
	sort.Strings(addrs)

	seen := map[string]bool{}
	out := make([]string, 0, len(candidates)+len(addrs))
	add := func(ep string) {
		ep = strings.TrimSpace(ep)
		if ep == "" || seen[ep] {
			return
		}
		seen[ep] = true
		out = append(out, ep)
	}
	for _, ep := range candidates {
		add(ep)
	}
	for _, addr := range addrs {
		add(addr + ":" + portStr)
	}
	return out
}

func electionPath() string {
	if Root == "" {
		return ""
	}
	return filepath.Join(Root, "conf", "election.json")
}

// LoadElectionState 启动时加载持久化的 Term 与 VotedFor, 防止重启导致同任期双投。
func LoadElectionState() {
	electionMu.Lock()
	defer electionMu.Unlock()
	p := electionPath()
	if p == "" {
		return
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return
	}
	var st ElectionPersist
	if json.Unmarshal(b, &st) == nil {
		electionSt.Term = st.Term
		electionSt.VotedFor = st.VotedFor
	}
}

func saveElectionLocked() error {
	p := electionPath()
	if p == "" {
		return nil
	}
	b, err := json.Marshal(ElectionPersist{
		Term:     electionSt.Term,
		VotedFor: electionSt.VotedFor,
	})
	if err != nil {
		return err
	}
	return writeFileAtomic(p, b, 0600)
}

// 心跳租约上限: 防止异常取值长期冻结选举
const maxLeaseMs = 30000

// electable 端点是否在主节点候选名单内(只比较主机部分)。名单为空说明尚未同步到配置, 不作限制。
func electable(ep string) bool {
	list := MasterList()
	if len(list) == 0 {
		return true
	}
	host := ep
	if i := strings.LastIndex(ep, ":"); i > 0 {
		host = ep[:i]
	}
	for _, c := range list {
		if endpointHasAddr(c, host) {
			return true
		}
	}
	return false
}

// GetElectionSnapshot 返回当前选主状态快照(供 /metrics 与 /api/cluster/status.json 使用)。
func GetElectionSnapshot() ElectionSnapshot {
	electionMu.Lock()
	defer electionMu.Unlock()
	return electionSt
}

// ResetElectionStateForTest 仅用于单测重置内存状态。
func ResetElectionStateForTest() {
	electionMu.Lock()
	electionSt = ElectionSnapshot{Mode: "quorum"}
	electionMu.Unlock()
	SetActingMaster(false)
}

// SetElectionMeta 更新观测元数据(不改动任期/投票)。
func SetElectionMeta(mode string, quorumSize, acks int) {
	electionMu.Lock()
	electionSt.Mode = mode
	electionSt.QuorumSize = quorumSize
	electionSt.LastAcks = acks
	electionMu.Unlock()
}

// SetStartupGrace 为非首选候选设置启动宽限期, 让优先级最高的主节点先完成首轮选主。
func SetStartupGrace(d time.Duration) {
	electionMu.Lock()
	defer electionMu.Unlock()
	grace := time.Now().Add(d)
	if grace.After(electionSt.LeaseUntil) {
		electionSt.LeaseUntil = grace
	}
}

// BeginElectionTerm 候选者发起新一轮选举: 任期+1 并投给自己, 持久化后返回新任期。
// 落盘失败时撤销并返回错误: 未持久化的自投票在重启后会丢失, 可能造成同任期双投。
func BeginElectionTerm(selfEp string) (uint64, error) {
	electionMu.Lock()
	defer electionMu.Unlock()
	oldTerm, oldVote := electionSt.Term, electionSt.VotedFor
	electionSt.Term++
	electionSt.VotedFor = selfEp
	if err := saveElectionLocked(); err != nil {
		electionSt.Term, electionSt.VotedFor = oldTerm, oldVote
		return oldTerm, err
	}
	return electionSt.Term, nil
}

// BecomeQuorumLeader 赢得法定多数选票后正式晋升为当前任期领导者并建立租约。
func BecomeQuorumLeader(term uint64, selfEp string, lease time.Duration, quorumSize, acks int) bool {
	electionMu.Lock()
	defer electionMu.Unlock()
	if term != electionSt.Term {
		return false
	}
	electionSt.Leader = selfEp
	electionSt.LeaseUntil = time.Now().Add(lease)
	electionSt.Mode = "quorum"
	electionSt.QuorumSize = quorumSize
	electionSt.LastAcks = acks
	SetActingMaster(true)
	return true
}

// RenewLeaderLease 领导者收到法定多数心跳确认后续约。until 以心跳发出时刻起算, 保证不晚于跟随者的租约到期。
func RenewLeaderLease(term uint64, until time.Time, quorumSize, acks int) bool {
	electionMu.Lock()
	defer electionMu.Unlock()
	if term != electionSt.Term {
		return false
	}
	electionSt.LeaseUntil = until
	electionSt.Mode = "quorum"
	electionSt.QuorumSize = quorumSize
	electionSt.LastAcks = acks
	return true
}

// StepDownQuorum 发现更高任期或失去法定多数租约时立即退位为跟随者。
func StepDownQuorum(newTerm uint64, newLeader string) {
	electionMu.Lock()
	defer electionMu.Unlock()
	changed := false
	if newTerm > electionSt.Term {
		electionSt.Term = newTerm
		electionSt.VotedFor = ""
		changed = true
	}
	if newLeader != "" {
		electionSt.Leader = newLeader
	} else {
		// 失去法定多数主动退位且暂无新领导者: 清空本机旧租约, 允许分区恢复后立即重新参选
		if IsSelfEndpoint(electionSt.Leader) {
			electionSt.Leader = ""
		}
		electionSt.LeaseUntil = time.Time{}
	}
	if changed {
		saveElectionLocked()
	}
	SetActingMaster(false)
}

// HandleVoteRequest 处理远端候选者的拉票请求(Raft RequestVote + 领导者租约护卫)。
func HandleVoteRequest(req VoteRequest) VoteResponse {
	localEpoch := LocalVersion().Epoch
	allowed := electable(req.Candidate)
	now := time.Now()

	electionMu.Lock()
	defer electionMu.Unlock()

	if !allowed {
		return VoteResponse{Term: electionSt.Term, Granted: false, Reason: "not_candidate"}
	}

	// 1) 租约护卫(防分区回归干扰): 当前已知领导者租约仍有效且不是该候选者时直接拒绝,
	//    避免被隔离节点无限自增 Term 后打断健康集群的现有领导者。
	if electionSt.Leader != "" && electionSt.Leader != req.Candidate && now.Before(electionSt.LeaseUntil) {
		return VoteResponse{
			Term:    electionSt.Term,
			Granted: false,
			Leader:  electionSt.Leader,
			Reason:  "leader_lease_active",
		}
	}

	// 2) 拒绝过期任期
	if req.Term < electionSt.Term {
		return VoteResponse{
			Term:    electionSt.Term,
			Granted: false,
			Leader:  electionSt.Leader,
			Reason:  "stale_term",
		}
	}

	// 3) 配置纪元新鲜度校验: 拒绝配置落后于本节点的候选者(放在推进任期之前, PreVote 与正式投票共用)
	if req.Epoch < localEpoch {
		return VoteResponse{
			Term:    electionSt.Term,
			Granted: false,
			Leader:  electionSt.Leader,
			Reason:  "stale_epoch",
		}
	}

	// Pre-Vote 阶段: 只做合法性判定, 不修改 Term / VotedFor / 落盘
	if req.PreVote {
		granted := req.Term > electionSt.Term || electionSt.VotedFor == "" || electionSt.VotedFor == req.Candidate
		reason := ""
		if !granted {
			reason = "already_voted"
		}
		return VoteResponse{
			Term:    electionSt.Term,
			Granted: granted,
			Leader:  electionSt.Leader,
			Reason:  reason,
		}
	}

	// 4) 看到更高任期: 推进本地任期、清空投票记录并退位
	if req.Term > electionSt.Term {
		electionSt.Term = req.Term
		electionSt.VotedFor = ""
		electionSt.Leader = ""
		SetActingMaster(false)
		saveElectionLocked()
	}

	// 5) 每任期最多投一票
	if electionSt.VotedFor == "" || electionSt.VotedFor == req.Candidate {
		prevVote := electionSt.VotedFor
		electionSt.VotedFor = req.Candidate
		if err := saveElectionLocked(); err != nil {
			electionSt.VotedFor = prevVote
			return VoteResponse{Term: electionSt.Term, Granted: false, Reason: "persist_failed"}
		}
		electionSt.LeaseUntil = now.Add(5 * time.Second) // 给刚投过票的候选短暂窗口, 避免同时抢票
		return VoteResponse{
			Term:    electionSt.Term,
			Granted: true,
		}
	}

	return VoteResponse{
		Term:    electionSt.Term,
		Granted: false,
		Leader:  electionSt.Leader,
		Reason:  "already_voted",
	}
}

// HandleHeartbeat 处理当前任期领导者的心跳续约(AppendEntries 简化版)。
func HandleHeartbeat(req HeartbeatRequest) HeartbeatResponse {
	localEpoch := LocalVersion().Epoch
	now := time.Now()
	leaseMs := req.LeaseMs
	if leaseMs < 3000 {
		leaseMs = 15000
	} else if leaseMs > maxLeaseMs {
		leaseMs = maxLeaseMs
	}
	allowed := electable(req.Leader)

	electionMu.Lock()
	defer electionMu.Unlock()

	if !allowed || req.Term < electionSt.Term {
		return HeartbeatResponse{
			Term:   electionSt.Term,
			OK:     false,
			Epoch:  localEpoch,
			Leader: electionSt.Leader,
		}
	}

	changed := false
	if req.Term > electionSt.Term {
		electionSt.Term = req.Term
		electionSt.VotedFor = req.Leader
		changed = true
	}
	electionSt.Leader = req.Leader
	electionSt.LeaseUntil = now.Add(time.Duration(leaseMs) * time.Millisecond)
	if !IsSelfEndpoint(req.Leader) {
		SetActingMaster(false)
	}
	if changed {
		saveElectionLocked()
	}
	return HeartbeatResponse{
		Term:   electionSt.Term,
		OK:     true,
		Epoch:  localEpoch,
		Leader: electionSt.Leader,
	}
}
