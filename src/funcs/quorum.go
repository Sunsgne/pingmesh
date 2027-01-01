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
//   - 只有明确投出的票和心跳确认才计入多数; 不支持选主接口的旧版节点(404)不计票, 否则两个互不可达的
//     候选者会各自把同一批旧节点算成支持者。从旧版整体升级期间可用 PINGMESH_ELECTION_MODE=legacy 过渡。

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
	rpcUnreachable
)

// 曾返回过有效报文签名的节点: 此后缺签名的响应一律视为被篡改
var signedPeers sync.Map

func postClusterJSON(endpoint, path string, reqBody interface{}, respBody interface{}, timeout time.Duration) rpcOutcome {
	raw, err := json.Marshal(reqBody)
	if err != nil {
		return rpcUnreachable
	}
	u, nonce := g.SignURLWithBody("http://"+endpoint+path, g.GetPassword(), raw)
	client := g.NewPeerClient(timeout)
	resp, err := client.Post(u, "application/json", bytes.NewReader(raw))
	if err != nil {
		return rpcUnreachable
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
	if resp.StatusCode != http.StatusOK {
		return rpcUnreachable
	}
	if sign := resp.Header.Get(g.BodySignHeader); sign != "" {
		if !g.VerifyResponseBody(path, nonce, sign, body) {
			seelog.Warnf("[quorum] response signature mismatch from %s%s, ignored", endpoint, path)
			return rpcUnreachable
		}
		signedPeers.Store(endpoint, true)
	} else if _, ok := signedPeers.Load(endpoint); ok {
		seelog.Warnf("[quorum] unsigned response from %s%s, ignored", endpoint, path)
		return rpcUnreachable
	}
	if err := json.Unmarshal(body, respBody); err != nil {
		return rpcUnreachable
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
		sentAt := time.Now()
		acks, higherTerm, higherLeader := broadcastHeartbeat(others, st.Term, selfEp, g.LocalVersion().Epoch)
		if higherTerm > st.Term {
			seelog.Infof("[quorum] discovered higher term %d (leader=%s), stepping down from term %d", higherTerm, higherLeader, st.Term)
			quorumLeaseMiss = 0
			g.StepDownQuorum(higherTerm, higherLeader)
			g.SetElectionMeta("quorum", quorum, acks)
			return
		}
		if acks >= quorum {
			quorumLeaseMiss = 0
			g.RenewLeaderLease(st.Term, sentAt.Add(quorumLeaseDur), quorum, acks)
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
	preVotes, preHigherTerm, preLeader := requestVotes(others, nextTerm, selfEp, g.LocalVersion().Epoch, true)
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
		// 少数派分区: Pre-Vote 失败即停止, 绝不递增 Term!
		g.SetElectionMeta("quorum", quorum, preVotes)
		g.SetActingMaster(false)
		seelog.Debugf("[quorum] pre-vote did not reach quorum for term %d (votes=%d/%d < %d), staying follower without bumping term",
			nextTerm, preVotes, len(voters), quorum)
		return
	}

	// Pre-Vote 达到法定多数 → 正式递增 Term 发起法定多数选主
	newTerm, err := g.BeginElectionTerm(selfEp)
	if err != nil {
		seelog.Error("[quorum] persist election state failed, skip this election: ", err)
		return
	}
	votes, higherTerm, activeLeader := requestVotes(others, newTerm, selfEp, g.LocalVersion().Epoch, false)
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
	// 未达法定多数(处于少数派分区): 严禁成为主节点
	g.SetElectionMeta("quorum", quorum, votes)
	g.SetActingMaster(false)
	seelog.Debugf("[quorum] election did not reach quorum for term %d (votes=%d/%d < %d), staying follower",
		newTerm, votes, len(voters), quorum)
}

func broadcastHeartbeat(others []string, term uint64, leader string, epoch int64) (acks int, higherTerm uint64, higherLeader string) {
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
			}
		}(ep)
	}
	wg.Wait()
	return
}

func requestVotes(others []string, term uint64, candidate string, epoch int64, preVote bool) (votes int, higherTerm uint64, activeLeader string) {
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
			}
		}(ep)
	}
	wg.Wait()
	return
}
