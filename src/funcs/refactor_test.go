package funcs

import (
	"database/sql"
	"testing"
	"time"

	"github.com/zenlenet/pingmesh/src/g"
	_ "modernc.org/sqlite"
)

func setupMemoryPingDB(t *testing.T) func() {
	t.Helper()
	origDB := g.Db
	origCfg := g.Cfg
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	_, err = db.Exec(`CREATE TABLE pinglog (
		logtime VARCHAR(20),
		target VARCHAR(64),
		maxdelay FLOAT,
		mindelay FLOAT,
		avgdelay FLOAT,
		sendpk INT,
		revcpk INT,
		losspk FLOAT,
		jitter FLOAT
	)`)
	if err != nil {
		t.Fatalf("create pinglog: %v", err)
	}
	g.Db = db
	g.Cfg = g.Config{Base: map[string]int{}}
	return func() {
		db.Close()
		g.Db = origDB
		g.Cfg = origCfg
	}
}

func TestEvalRuleWindowTailSustainAntiNoise(t *testing.T) {
	cleanup := setupMemoryPingDB(t)
	defer cleanup()

	now := time.Now()
	// 模拟 6 个 10s 采样：前 2 次轻微丢包 1.5%，后 4 次完全正常（0% 丢包）
	samples := []struct {
		offset time.Duration
		loss   float64
	}{
		{-55 * time.Second, 1.5},
		{-45 * time.Second, 1.5},
		{-35 * time.Second, 0},
		{-25 * time.Second, 0},
		{-15 * time.Second, 0},
		{-5 * time.Second, 0},
	}
	for _, s := range samples {
		ts := now.Add(s.offset).Format("2006-01-02 15:04:05")
		if _, err := g.Db.Exec(`INSERT INTO pinglog(logtime,target,avgdelay,losspk,jitter) VALUES(?,?,?,?,?)`,
			ts, "10.0.0.2", 30.0, s.loss, 1.0); err != nil {
			t.Fatalf("insert: %v", err)
		}
	}
	rule := map[string]string{
		"Thdchecksec": "60",
		"Thdoccnum":   "2",
		"Thdloss":     "1",
		"Thdavgdelay": "200",
	}

	// 默认开启持续性抗噪：尾部 4 个样本已自愈，TailBadStreak==0，抑制误报
	ok, b := evalRuleWindow("10.0.0.2", rule)
	if !ok {
		t.Fatalf("expected transient blip to be suppressed, got ok=false (badN=%d tail=%d)", b.BadN, b.TailBadStreak)
	}
	if b.BadN != 2 || b.TailBadStreak != 0 || b.MaxBadStreak != 2 {
		t.Fatalf("unexpected breach stats: %+v", b)
	}

	// 若显式关闭抗噪(Alertsustain=-1)，应退回纯计数模式并触发告警
	g.Cfg.Base["Alertsustain"] = -1
	okNoSustain, _ := evalRuleWindow("10.0.0.2", rule)
	if okNoSustain {
		t.Fatalf("expected pure-count mode to alert when Alertsustain=-1")
	}

	// 恢复默认抗噪，新来一个当前仍在丢包的尾部样本 -> TailBadStreak=1 -> 立即告警
	g.Cfg.Base["Alertsustain"] = 0
	if _, err := g.Db.Exec(`INSERT INTO pinglog(logtime,target,avgdelay,losspk,jitter) VALUES(?,?,?,?,?)`,
		now.Format("2006-01-02 15:04:05"), "10.0.0.2", 32.0, 2.0, 1.2); err != nil {
		t.Fatalf("insert tail: %v", err)
	}
	okActive, b2 := evalRuleWindow("10.0.0.2", rule)
	if okActive || b2.TailBadStreak != 1 {
		t.Fatalf("expected active tail failure to alert, got ok=%v tail=%d", okActive, b2.TailBadStreak)
	}
}

func TestAlertSeverityTieringAndWecomMentionAll(t *testing.T) {
	origCfg := g.Cfg
	defer func() { g.Cfg = origCfg }()
	g.Cfg = g.Config{Base: map[string]int{}}

	// 场景 1: 单条链路 1.5% 轻度丢包 -> warning (P2) -> 默认不 @all
	minorItem := pendingNotify{
		log:  g.AlertLog{Fromip: "10.0.0.1", Targetip: "10.0.0.2", Loss: 1.5, AvgDelay: 40},
		rule: map[string]string{"Thdavgdelay": "200", "Thdloss": "1"},
	}
	sev := classifyEventSeverity("", 1, []MatrixSuspect{{Kind: "link_uni"}}, []pendingNotify{minorItem}, nil)
	if sev != "warning" {
		t.Fatalf("expected warning for minor single-link 1.5%% loss, got %q", sev)
	}
	warnMsg := alertMsg{Kind: "digest", Severity: "warning", Link: "A → B"}
	if msgs := wecomMessages(warnMsg); len(msgs) != 1 {
		t.Fatalf("expected P2 warning not to append @all text message by default, got %d msgs", len(msgs))
	}

	// 开启 Mentionwarn=1 后，P2 也 @all
	g.Cfg.Base["Mentionwarn"] = 1
	if msgs := wecomMessages(warnMsg); len(msgs) != 2 {
		t.Fatalf("expected Mentionwarn=1 to include @all text message, got %d msgs", len(msgs))
	}
	g.Cfg.Base["Mentionwarn"] = 0

	// 场景 2: 单链路丢包 >= 5% -> critical (P1) -> @all
	heavyItem := pendingNotify{
		log:  g.AlertLog{Fromip: "10.0.0.1", Targetip: "10.0.0.2", Loss: 8.0, AvgDelay: 40},
		rule: map[string]string{"Thdavgdelay": "200", "Thdloss": "1"},
	}
	if sev := classifyEventSeverity("", 1, []MatrixSuspect{{Kind: "link_uni"}}, []pendingNotify{heavyItem}, nil); sev != "critical" {
		t.Fatalf("expected critical for >=5%% loss, got %q", sev)
	}

	// 场景 3: 节点级根因 / 探针离线 / 多链路 -> critical (P1)
	if sev := classifyEventSeverity("", 1, []MatrixSuspect{{Kind: "node_out"}}, []pendingNotify{minorItem}, nil); sev != "critical" {
		t.Fatalf("expected critical for node_out suspect, got %q", sev)
	}
	if sev := classifyEventSeverity("probe", 1, nil, nil, nil); sev != "critical" {
		t.Fatalf("expected critical for probe offline, got %q", sev)
	}
	critMsg := alertMsg{Kind: "digest", Severity: "critical", Link: "节点 A"}
	if msgs := wecomMessages(critMsg); len(msgs) != 2 {
		t.Fatalf("expected P1 critical to include @all text message, got %d msgs", len(msgs))
	}
}
