package funcs

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/cihub/seelog"
	"github.com/zenlenet/pingmesh/src/g"
)

// Quorum 选主与租约心跳循环:
//   - 每 5 秒执行一次 QuorumTick(), 领导者通过 /api/cluster/heartbeat.json 向全体投票节点续约(租约 15 秒);
//   - 失去法定多数(>= floor(N/2)+1)时租约过期即主动退位, 根除分区脑裂;
//   - 备选节点在租约过期后按优先级错峰发起 /api/cluster/vote.json 拉票, 赢得法定多数后晋升为唯一代理主节点;
//   - 滚动升级兼容: 仅当"可达节点明确返回 404(旧版二进制)"且 acks+legacy404 >= quorum 时视为升级过渡期,
//     网络不可达(超时/连接拒绝)永远不会触发 legacy 回退, 从而在全量升级后 100% 强制法定多数。

const (
	quorumTickInterval = 5 * time.Second
	quorumLeaseDur     = 15 * time.Second
	quorumRPCTimeout   = 2500 * time.Millisecond
)

var (
	quorumStartOnce sync.Once
	quorumTickMu    sync.Mutex
	quorumLeaseMiss int
)

// StartQuorumElection 启动后台法定多数选主/心跳循环(仅启动一次)。
func StartQuorumElection() {
	if !g.QuorumEnabled() {
		return
	}
	quorumStartOnce.Do(func() {
		g.LoadElectionState()
		// 非首选候选启动时设置短宽限期, 让优先级最高的主节点先完成首轮选主
		candidates := g.MasterList()
		if len(candidates) > 0 && !g.IsSelfEndpoint(candidates[0]) {
			g.SetStartupGrace(10 * time.Second)
		}
		go func() {
			// 启动后稍等 HTTP 端口就绪再开始第一轮选主
			time.Sleep(2 * time.Second)
			for {
				if g.ClusterActive() {
					QuorumTick()
				}
				time.Sleep(quorumTickInterval)
			}
		}()
	})
}

func candidatePriority(selfEp string, candidates []string) int {
	for i, ep := range candidates {
		if g.IsSelfEndpoint(ep) || ep == selfEp {
			return i
		}
	}
	return -1
}

type rpcOutcome int

const (
	rpcOK rpcOutcome = iota
	rpcLegacy404
	rpcUnreachable
)

func postClusterJSON(endpoint, path string, reqBody interface{}, respBody interface{}, timeout time.Duration) rpcOutcome {
	raw, err := json.Marshal(reqBody)
	if err != nil {
		return rpcUnreachable
	}
	u := g.SignURL("http://"+endpoint+path, g.GetPassword())
	client := g.NewHTTPClient(timeout)
	resp, err := client.Post(u, "application/json", bytes.NewReader(raw))
	if err != nil {
		return rpcUnreachable
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
	if resp.StatusCode == http.StatusNotFound {
		return rpcLegacy404
	}
	if resp.StatusCode != http.StatusOK {
		return rpcUnreachable
	}
	if err := json.Unmarshal(body, respBody); err != nil {
		return rpcLegacy404
	}
	return rpcOK
}

// QuorumTick 单次法定多数选主/租约维护步进(可由测试直接调用)。
func QuorumTick() {
	if !g.QuorumEnabled() {
		return
	}
	quorumTickMu.Lock()
	defer quorumTickMu.Unlock()

	voters := g.VoterList()
	candidates := g.MasterList()
	selfEp := g.SelfEndpoint()

	// 单节点独立运行
	if len(voters) <= 1 {
		g.CfgLock.RLock()
		isCloud := g.Cfg.Mode != nil && g.Cfg.Mode["Type"] == "cloud"
		g.CfgLock.RUnlock()
		g.SetElectionMeta("standalone", 1, 1)
		if !isCloud {
			g.SetActingMaster(true)
		}
		return
	}

	quorum := len(voters)/2 + 1
	others := make([]string, 0, len(voters)-1)
	for _, ep := range voters {
		if !g.IsSelfEndpoint(ep) {
			others = append(others, ep)
		}
	}
	st := g.GetElectionSnapshot()

	// 情况 1: 本节点当前是代理主节点 → 向全体投票节点发送租约心跳
	if g.IsActingMaster() {
		acks, legacy404, higherTerm, higherLeader := broadcastHeartbeat(others, st.Term, selfEp, g.LocalVersion().Epoch)
		if higherTerm > st.Term {
			seelog.Infof("[quorum] discovered higher term %d (leader=%s), stepping down from term %d", higherTerm, higherLeader, st.Term)
			quorumLeaseMiss = 0
			g.StepDownQuorum(higherTerm, higherLeader)
			g.SetElectionMeta("quorum", quorum, acks)
			return
		}
		if acks >= quorum {
			quorumLeaseMiss = 0
			g.RenewLeaderLease(st.Term, quorumLeaseDur, quorum, acks)
			return
		}
		// 滚动升级过渡兼容: 可达旧版节点返回 404, 与新版 acks 合计达到法定多数
		if legacy404 > 0 && acks+legacy404 >= quorum {
			quorumLeaseMiss = 0
			g.RenewLeaderLease(st.Term, quorumLeaseDur, quorum, acks+legacy404)
			g.SetElectionMeta("legacy", quorum, acks+legacy404)
			return
		}
		// 未达法定多数(发生网络分区或过半数节点失联): 租约到期即退位
		quorumLeaseMiss++
		g.SetElectionMeta("quorum", quorum, acks)
		if time.Now().After(st.LeaseUntil) || quorumLeaseMiss >= 2 {
			seelog.Warnf("[quorum] lost quorum (acks=%d/%d, need=%d, term=%d), stepping down to prevent split-brain",
				acks, len(voters), quorum, st.Term)
			quorumLeaseMiss = 0
			g.StepDownQuorum(st.Term, "")
		}
		return
	}

	// 情况 2: 非主节点
	prio := candidatePriority(selfEp, candidates)
	if prio < 0 {
		// 纯投票/见证 Agent: 不参选, 只被动投票与接收心跳
		g.SetElectionMeta("quorum", quorum, st.LastAcks)
		g.SetActingMaster(false)
		return
	}

	// 现有领导者租约未过期: 保持跟随
	now := time.Now()
	if now.Before(st.LeaseUntil) {
		g.SetElectionMeta("quorum", quorum, st.LastAcks)
		return
	}
	// 非首选候选在租约过期后按优先级错峰让出短暂窗口, 避免同时抢票
	if prio > 0 && !st.LeaseUntil.IsZero() {
		stagger := time.Duration(prio) * 3 * time.Second
		if stagger > 12*time.Second {
			stagger = 12 * time.Second
		}
		if now.Before(st.LeaseUntil.Add(stagger)) {
			g.SetElectionMeta("quorum", quorum, st.LastAcks)
			return
		}
	}

	// 先行 Pre-Vote(Raft §9.6): 在不递增持久化 Term 的前提下探测是否能拿到法定多数,
	// 防止被隔离的少数派候选无限抬高 Term 并在分区恢复后迫使健康领导者退位。
	nextTerm := st.Term + 1
	preVotes, preLegacy404, preHigherTerm, preLeader := requestVotes(others, nextTerm, selfEp, g.LocalVersion().Epoch, true)
	if preHigherTerm > st.Term {
		g.StepDownQuorum(preHigherTerm, preLeader)
		g.SetElectionMeta("quorum", quorum, preVotes)
		return
	}
	if preLeader != "" && preVotes < quorum {
		g.SetStartupGrace(quorumTickInterval)
		g.SetElectionMeta("quorum", quorum, preVotes)
		return
	}
	if preVotes < quorum {
		// 滚动升级过渡兼容: 可达旧版 404 节点合计达到法定多数时继续走旧兼容分支
		if preLegacy404 > 0 && preVotes+preLegacy404 >= quorum {
			higherAlive := false
			for i := 0; i < prio; i++ {
				if _, ok := probeClusterInfo(candidates[i], 2*time.Second); ok {
					higherAlive = true
					break
				}
			}
			if !higherAlive {
				newTerm := g.BeginElectionTerm(selfEp)
				if g.BecomeQuorumLeader(newTerm, selfEp, quorumLeaseDur, quorum, preVotes+preLegacy404) {
					g.SetElectionMeta("legacy", quorum, preVotes+preLegacy404)
					seelog.Infof("[quorum] elected acting master in rolling-upgrade mode for term %d (votes=%d legacy=%d quorum=%d)",
						newTerm, preVotes, preLegacy404, quorum)
				}
			}
			return
		}
		// 少数派分区: Pre-Vote 失败即停止, 绝不递增 Term!
		g.SetElectionMeta("quorum", quorum, preVotes)
		g.SetActingMaster(false)
		seelog.Debugf("[quorum] pre-vote did not reach quorum for term %d (votes=%d/%d < %d), staying follower without bumping term",
			nextTerm, preVotes, len(voters), quorum)
		return
	}

	// Pre-Vote 达到法定多数 → 正式递增 Term 发起法定多数选主
	newTerm := g.BeginElectionTerm(selfEp)
	votes, legacy404, higherTerm, activeLeader := requestVotes(others, newTerm, selfEp, g.LocalVersion().Epoch, false)
	if higherTerm > newTerm {
		g.StepDownQuorum(higherTerm, activeLeader)
		g.SetElectionMeta("quorum", quorum, votes)
		return
	}
	if activeLeader != "" && votes < quorum {
		// 集群已有租约未过期的健康领导者
		g.SetStartupGrace(quorumTickInterval)
		g.SetElectionMeta("quorum", quorum, votes)
		return
	}
	if votes >= quorum {
		if g.BecomeQuorumLeader(newTerm, selfEp, quorumLeaseDur, quorum, votes) {
			seelog.Infof("[quorum] elected acting master for term %d (votes=%d/%d, quorum=%d)", newTerm, votes, len(voters), quorum)
			// 立即发一轮心跳建立租约, 防止其余候选发起新一轮选举
			broadcastHeartbeat(others, newTerm, selfEp, g.LocalVersion().Epoch)
		}
		return
	}
	if legacy404 > 0 && votes+legacy404 >= quorum {
		// 滚动升级过渡: 检查是否还有更高优先级的候选在线
		higherAlive := false
		for i := 0; i < prio; i++ {
			if _, ok := probeClusterInfo(candidates[i], 2*time.Second); ok {
				higherAlive = true
				break
			}
		}
		if !higherAlive {
			if g.BecomeQuorumLeader(newTerm, selfEp, quorumLeaseDur, quorum, votes+legacy404) {
				g.SetElectionMeta("legacy", quorum, votes+legacy404)
				seelog.Infof("[quorum] elected acting master in rolling-upgrade mode for term %d (votes=%d legacy=%d quorum=%d)",
					newTerm, votes, legacy404, quorum)
			}
		}
		return
	}

	// 未达法定多数(处于少数派分区): 严禁成为主节点
	g.SetElectionMeta("quorum", quorum, votes)
	g.SetActingMaster(false)
	seelog.Debugf("[quorum] election did not reach quorum for term %d (votes=%d/%d < %d), staying follower",
		newTerm, votes, len(voters), quorum)
}

func broadcastHeartbeat(others []string, term uint64, leader string, epoch int64) (acks, legacy404 int, higherTerm uint64, higherLeader string) {
	acks = 1 // 自己
	req := g.HeartbeatRequest{
		Term:    term,
		Leader:  leader,
		Epoch:   epoch,
		LeaseMs: quorumLeaseDur.Milliseconds(),
	}
	var mu sync.Mutex
	var wg sync.WaitGroup
	sem := make(chan struct{}, 16)
	for _, ep := range others {
		wg.Add(1)
		sem <- struct{}{}
		go func(target string) {
			defer func() { <-sem; wg.Done() }()
			var resp g.HeartbeatResponse
			out := postClusterJSON(target, "/api/cluster/heartbeat.json", req, &resp, quorumRPCTimeout)
			mu.Lock()
			defer mu.Unlock()
			switch out {
			case rpcOK:
				if resp.OK {
					acks++
				} else if resp.Term > higherTerm {
					higherTerm = resp.Term
					higherLeader = resp.Leader
				}
			case rpcLegacy404:
				legacy404++
			}
		}(ep)
	}
	wg.Wait()
	return
}

func requestVotes(others []string, term uint64, candidate string, epoch int64, preVote bool) (votes, legacy404 int, higherTerm uint64, activeLeader string) {
	votes = 1 // 投给自己
	req := g.VoteRequest{
		Term:      term,
		Candidate: candidate,
		Epoch:     epoch,
		PreVote:   preVote,
	}
	var mu sync.Mutex
	var wg sync.WaitGroup
	sem := make(chan struct{}, 16)
	for _, ep := range others {
		wg.Add(1)
		sem <- struct{}{}
		go func(target string) {
			defer func() { <-sem; wg.Done() }()
			var resp g.VoteResponse
			out := postClusterJSON(target, "/api/cluster/vote.json", req, &resp, quorumRPCTimeout)
			mu.Lock()
			defer mu.Unlock()
			switch out {
			case rpcOK:
				if resp.Granted {
					votes++
				} else {
					if resp.Term > higherTerm {
						higherTerm = resp.Term
					}
					if resp.Leader != "" && (resp.Reason == "leader_lease_active" || resp.Term >= higherTerm) {
						activeLeader = resp.Leader
					}
				}
			case rpcLegacy404:
				legacy404++
			}
		}(ep)
	}
	wg.Wait()
	return
}
