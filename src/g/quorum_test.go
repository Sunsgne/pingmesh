package g

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestQuorumVoteSafetyAndPersistence(t *testing.T) {
	oldRoot := Root
	Root = t.TempDir()
	_ = os.MkdirAll(filepath.Join(Root, "conf"), 0755)
	defer func() {
		Root = oldRoot
		ResetElectionStateForTest()
	}()

	CfgLock.Lock()
	oldMode := Cfg.Mode
	Cfg.Mode = map[string]string{"Epoch": "10"}
	CfgLock.Unlock()
	defer func() {
		CfgLock.Lock()
		Cfg.Mode = oldMode
		CfgLock.Unlock()
	}()

	ResetElectionStateForTest()

	// 1) 同任期最多投一票
	r1 := HandleVoteRequest(VoteRequest{Term: 1, Candidate: "10.0.0.1:8899", Epoch: 10})
	if !r1.Granted || r1.Term != 1 {
		t.Fatalf("first vote should be granted, got %+v", r1)
	}
	r2 := HandleVoteRequest(VoteRequest{Term: 1, Candidate: "10.0.0.2:8899", Epoch: 10})
	if r2.Granted || r2.Reason != "already_voted" {
		t.Fatalf("second candidate in same term must be rejected, got %+v", r2)
	}

	// 2) 重启持久化恢复: 相同任期绝不能重投他人
	ResetElectionStateForTest()
	LoadElectionState()
	r3 := HandleVoteRequest(VoteRequest{Term: 1, Candidate: "10.0.0.2:8899", Epoch: 10})
	if r3.Granted {
		t.Fatalf("after restart, voter must NOT double-vote in term 1, got %+v", r3)
	}

	// 3) 拒绝配置纪元落后的候选者
	r4 := HandleVoteRequest(VoteRequest{Term: 2, Candidate: "10.0.0.2:8899", Epoch: 5})
	if r4.Granted || r4.Reason != "stale_epoch" {
		t.Fatalf("stale epoch candidate must be rejected, got %+v", r4)
	}

	// 4) 收到领导者心跳后激活租约护卫: 分区回归的高任期节点不能打断健康领导者
	hb := HandleHeartbeat(HeartbeatRequest{Term: 2, Leader: "10.0.0.1:8899", Epoch: 10, LeaseMs: 15000})
	if !hb.OK || hb.Term != 2 {
		t.Fatalf("heartbeat should succeed, got %+v", hb)
	}
	r5 := HandleVoteRequest(VoteRequest{Term: 99, Candidate: "10.0.0.9:8899", Epoch: 10})
	if r5.Granted || r5.Reason != "leader_lease_active" || GetElectionSnapshot().Term != 2 {
		t.Fatalf("lease guard should block disruptive higher-term vote without bumping term, got %+v term=%d", r5, GetElectionSnapshot().Term)
	}

	// 5) 心跳拒绝过期任期
	hbOld := HandleHeartbeat(HeartbeatRequest{Term: 1, Leader: "10.0.0.9:8899", Epoch: 10, LeaseMs: 15000})
	if hbOld.OK || hbOld.Term != 2 {
		t.Fatalf("stale heartbeat should be rejected, got %+v", hbOld)
	}

	// 6) Pre-Vote 不得修改本地 Term 或 VotedFor
	ResetElectionStateForTest()
	pv := HandleVoteRequest(VoteRequest{Term: 5, Candidate: "10.0.0.3:8899", Epoch: 10, PreVote: true})
	if !pv.Granted {
		t.Fatalf("pre-vote should be granted on clean voter, got %+v", pv)
	}
	if snap := GetElectionSnapshot(); snap.Term != 0 || snap.VotedFor != "" {
		t.Fatalf("pre-vote must NOT mutate term or votedFor, got %+v", snap)
	}
}

func TestVoterListIncludesAllMeshWitnesses(t *testing.T) {
	CfgLock.Lock()
	oldPort, oldMode, oldNet := Cfg.Port, Cfg.Mode, Cfg.Network
	Cfg.Port = 8899
	Cfg.Mode = map[string]string{
		"Master":     "10.100.1.8:8899",
		"Standbys":   "10.100.1.3:8899",
		"MasterAuto": "false",
	}
	Cfg.Network = map[string]NetworkMember{
		"10.100.1.8": {Addr: "10.100.1.8", Pingmesh: true},
		"10.100.1.3": {Addr: "10.100.1.3", Pingmesh: true},
		"10.100.1.1": {Addr: "10.100.1.1", Pingmesh: true},
		"10.100.1.2": {Addr: "10.100.1.2", Pingmesh: true},
		"10.100.1.9": {Addr: "10.100.1.9", Pingmesh: false},
	}
	CfgLock.Unlock()
	defer func() {
		CfgLock.Lock()
		Cfg.Port, Cfg.Mode, Cfg.Network = oldPort, oldMode, oldNet
		CfgLock.Unlock()
	}()

	// MasterList 仅包含 2 个候选者(主 + 备), 而 VoterList 纳入全部 4 个 Pingmesh 节点(法定多数=3)
	if cands := MasterList(); len(cands) != 2 {
		t.Fatalf("MasterList len = %d, want 2: %v", len(cands), cands)
	}
	voters := VoterList()
	if len(voters) != 4 {
		t.Fatalf("VoterList len = %d, want 4: %v", len(voters), voters)
	}

	// 验证退位清除 ActingMaster
	oldRoot := Root
	Root = ""
	defer func() { Root = oldRoot }()
	ResetElectionStateForTest()
	term, err := BeginElectionTerm("10.100.1.8:8899")
	if err != nil {
		t.Fatal(err)
	}
	BecomeQuorumLeader(term, "10.100.1.8:8899", 10*time.Second, 3, 4)
	if !IsActingMaster() {
		t.Fatal("expected acting master after winning quorum")
	}
	StepDownQuorum(2, "10.100.1.3:8899")
	if IsActingMaster() {
		t.Fatal("expected acting master false after step-down")
	}
}

func TestElectionRejectsNonCandidateAndCapsLease(t *testing.T) {
	CfgLock.Lock()
	oldMode, oldPort := Cfg.Mode, Cfg.Port
	Cfg.Port = 8899
	Cfg.Mode = map[string]string{"Master": "10.0.0.1:8899", "Standbys": "10.0.0.2:8899", "Epoch": "1"}
	CfgLock.Unlock()
	ResetElectionStateForTest()
	defer func() {
		CfgLock.Lock()
		Cfg.Mode, Cfg.Port = oldMode, oldPort
		CfgLock.Unlock()
		ResetElectionStateForTest()
	}()

	if r := HandleHeartbeat(HeartbeatRequest{Term: 9, Leader: "10.0.0.7:8899", Epoch: 1, LeaseMs: 15000}); r.OK || GetElectionSnapshot().Term != 0 {
		t.Fatalf("heartbeat from a non-candidate must be rejected without changing the term: %+v", r)
	}
	if r := HandleVoteRequest(VoteRequest{Term: 1, Candidate: "10.0.0.7:8899", Epoch: 1}); r.Granted {
		t.Fatalf("non-candidate must not get a vote: %+v", r)
	}
	if r := HandleHeartbeat(HeartbeatRequest{Term: 1, Leader: "10.0.0.1:8899", Epoch: 1, LeaseMs: 1 << 40}); !r.OK {
		t.Fatalf("heartbeat from the primary rejected: %+v", r)
	}
	if left := time.Until(GetElectionSnapshot().LeaseUntil); left > 31*time.Second {
		t.Fatalf("lease not capped: %v", left)
	}
}

func TestVoteNotGrantedWhenPersistFails(t *testing.T) {
	oldRoot := Root
	Root = filepath.Join(t.TempDir(), "missing")
	CfgLock.Lock()
	oldMode := Cfg.Mode
	Cfg.Mode = map[string]string{"Epoch": "1"}
	CfgLock.Unlock()
	ResetElectionStateForTest()
	defer func() {
		Root = oldRoot
		CfgLock.Lock()
		Cfg.Mode = oldMode
		CfgLock.Unlock()
		ResetElectionStateForTest()
	}()
	if r := HandleVoteRequest(VoteRequest{Term: 1, Candidate: "10.0.0.1:8899", Epoch: 1}); r.Granted || r.Reason != "persist_failed" {
		t.Fatalf("vote must not be granted when it cannot be persisted: %+v", r)
	}
	if _, err := BeginElectionTerm("10.0.0.1:8899"); err == nil {
		t.Fatal("starting a term must fail when it cannot be persisted")
	}
}
