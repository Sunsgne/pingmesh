package funcs

import (
	"net/url"
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/zenlenet/pingmesh/src/g"
	_ "modernc.org/sqlite"
)

func openTestDB(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", "file::memory:?cache=shared")
	if err != nil {
		t.Fatal(err)
	}
	oldDb := g.Db
	g.Db = db
	g.InitDbSchema()
	t.Cleanup(func() {
		db.Close()
		g.Db = oldDb
	})
	return db
}

func TestEventMergeOppositeDirectionWithinWindow(t *testing.T) {
	sent := resetEvents(t)
	all := present("A|B", "B|A")
	t0 := time.Date(2026, 12, 5, 10, 0, 0, 0, time.Local)
	// 第 0 秒 A→B 先触发
	settleEvents(sweepDelta{
		newBad:  []pendingNotify{badLink("A", "B")},
		present: all, now: t0,
		cells: []meshCell{
			{FromIP: "A", FromName: "A", ToIP: "B", ToName: "B", OK: false},
			{FromIP: "B", FromName: "B", ToIP: "A", ToName: "A", OK: true},
		},
	})
	// 第 10 秒反向 B→A 触发：应在 45s 归并窗内并入同一事件，不重复发告警
	settleEvents(sweepDelta{
		newBad:  []pendingNotify{badLink("B", "A")},
		present: all, now: t0.Add(10 * time.Second),
		cells: []meshCell{
			{FromIP: "A", FromName: "A", ToIP: "B", ToName: "B", OK: false},
			{FromIP: "B", FromName: "B", ToIP: "A", ToName: "A", OK: false},
		},
	})
	if count(*sent, "digest") != 1 {
		t.Fatalf("expected 1 merged alert, got %d", count(*sent, "digest"))
	}
	// 只恢复 A→B 不能结单
	settleEvents(sweepDelta{recovered: []string{"A|B"}, present: all, now: t0.Add(3 * time.Minute)})
	if count(*sent, "digest_recovery") != 0 {
		t.Fatal("partial recovery must not close merged event")
	}
	// B→A 也恢复后发出唯一一条恢复通知，恢复链路 2 / 2
	settleEvents(sweepDelta{recovered: []string{"B|A"}, present: all, now: t0.Add(4 * time.Minute)})
	if count(*sent, "digest_recovery") != 1 {
		t.Fatalf("expected 1 recovery, got %d", count(*sent, "digest_recovery"))
	}
	rec := (*sent)[len(*sent)-1]
	if !strings.Contains(rec.Plain, "2 / 2") {
		t.Fatalf("expected 2 / 2 in recovery, got: %s", rec.Plain)
	}
}

func TestAckEventStopsReminder(t *testing.T) {
	openTestDB(t)
	sent := resetEvents(t)
	all := present("A|B")
	t0 := time.Now().Add(-35 * time.Minute)
	settleEvents(sweepDelta{
		newBad:  []pendingNotify{badLink("A", "B")},
		present: all, now: t0, remind: 30 * time.Minute,
	})
	if count(*sent, "digest") != 1 {
		t.Fatalf("want 1 alert")
	}
	id := strings.TrimPrefix((*sent)[0].Fields[0][1], "#")
	if err := AckEventByID(id, "ops", "ISP maintenance"); err != nil {
		t.Fatalf("AckEventByID failed: %v", err)
	}
	// 已经过去 35 分钟（> 30m 提醒间隔），但确认后 24h 内不应再提醒
	settleEvents(sweepDelta{present: all, now: time.Now(), remind: 30 * time.Minute})
	if count(*sent, "digest_reminder") != 0 {
		t.Fatalf("acked event must not send reminder, got %d", count(*sent, "digest_reminder"))
	}
	recs := ListAlertEvents(t0.Add(-time.Hour).Format("2006-01-02 15:04:05"), time.Now().Add(time.Hour).Format("2006-01-02 15:04:05"))
	if len(recs) != 1 || !recs[0].Acked || recs[0].AckBy != "ops" {
		t.Fatalf("expected acked record in ListAlertEvents, got %+v", recs)
	}
}

func TestProbeDownEventAndRecovery(t *testing.T) {
	sent := resetEvents(t)
	all := present("PROBE|10.100.1.5")
	t0 := time.Date(2026, 12, 5, 11, 0, 0, 0, time.Local)
	settleEvents(sweepDelta{
		newProbeBad: []probeDownNotice{{Addr: "10.100.1.5", Name: "TYO-EQTY2"}},
		present:     all, now: t0,
	})
	if count(*sent, "digest") != 1 || !strings.Contains((*sent)[0].Title, "探针离线") {
		t.Fatalf("expected probe down alert, got %+v", *sent)
	}
	settleEvents(sweepDelta{
		recovered: []string{"PROBE|10.100.1.5"},
		present:   all, now: t0.Add(5 * time.Minute),
	})
	if count(*sent, "digest_recovery") != 1 {
		t.Fatalf("expected 1 probe recovery, got %d", count(*sent, "digest_recovery"))
	}
}

func TestProbeDownClockSkewReason(t *testing.T) {
	resp := &http.Response{
		StatusCode: http.StatusUnauthorized,
		Header: http.Header{
			"X-Pingmesh-Auth-Reason": []string{"clock_skew"},
			"X-Pingmesh-Clock-Skew":  []string{"-32207"},
		},
	}
	reason := probeHTTPErrorReason(resp, nil)
	if !strings.Contains(reason, "时钟偏差") || !strings.Contains(reason, "比主节点快 32207 秒") {
		t.Fatalf("expected clock skew diagnosis, got %q", reason)
	}
	if r := probeHTTPErrorReason(nil, errors.New("dial tcp 10.100.1.15:8899: connect: connection refused")); !strings.Contains(r, "拒绝连接") {
		t.Fatalf("expected refused diagnosis, got %q", r)
	}

	sent := resetEvents(t)
	all := present("PROBE|10.100.1.15")
	t0 := time.Date(2026, 12, 10, 6, 24, 33, 0, time.Local)
	settleEvents(sweepDelta{
		newProbeBad: []probeDownNotice{{Addr: "10.100.1.15", Name: "PEK-BJHK", Reason: reason}},
		present:     all, now: t0,
	})
	if count(*sent, "digest") != 1 {
		t.Fatalf("expected 1 probe alert, got %+v", *sent)
	}
	joined := ""
	for _, f := range (*sent)[0].Fields {
		joined += f[0] + ":" + f[1] + "\n"
	}
	if !strings.Contains(joined, "时钟偏差") || !strings.Contains(joined, "32207") {
		t.Fatalf("expected clock skew detail in alert fields, got:\n%s", joined)
	}
}

func TestLocalizeFocusDoesNotDropNonIsolated(t *testing.T) {
	// A-B 是孤立异常点对；C-D 两端还有 C-E 异常（非孤立）。同轮两者都必须在标题中体现
	cells := []meshCell{
		{FromIP: "A", FromName: "A", ToIP: "B", ToName: "B", OK: false},
		{FromIP: "A", FromName: "A", ToIP: "C", ToName: "C", OK: true},
		{FromIP: "B", FromName: "B", ToIP: "C", ToName: "C", OK: true},
		{FromIP: "C", FromName: "C", ToIP: "D", ToName: "D", OK: false},
		{FromIP: "C", FromName: "C", ToIP: "E", ToName: "E", OK: false},
	}
	v := localizeFocus(cells, map[string]bool{"A|B": true, "C|D": true})
	if !strings.Contains(v.Headline, "A → B") || !strings.Contains(v.Headline, "C → D") {
		t.Fatalf("headline dropped non-isolated pair: %q", v.Headline)
	}
}

func TestRuleThresholdZeroDoesNotFalseAlert(t *testing.T) {
	openTestDB(t)
	now := time.Now().Format("2006-01-02 15:04:05")
	g.DLock.Lock()
	_, err := g.Db.Exec(`INSERT INTO pinglog(logtime, target, maxdelay, mindelay, avgdelay, sendpk, revcpk, losspk, jitter) VALUES(?,?,?,?,?,?,?,?,?)`,
		now, "10.0.0.2", 20, 10, 15, 10, 10, 0, 1)
	g.DLock.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	// 丢包阈值设为 0 表示不按丢包告警；延迟 15 < 200，不应告警
	rule := map[string]string{
		"Addr":        "10.0.0.2",
		"Thdavgdelay": "200",
		"Thdloss":     "0",
		"Thdchecksec": "300",
		"Thdoccnum":   "1",
	}
	if !CheckAlertStatus(rule) {
		t.Fatal("CheckAlertStatus false-alerted when Thdloss=0 and loss=0")
	}
	ok, b := evalRuleWindow("10.0.0.2", rule)
	if !ok || b.BadN != 0 || b.Samples != 1 {
		t.Fatalf("evalRuleWindow unexpected: ok=%v b=%+v", ok, b)
	}
}

func TestGlobalMuteAndAlertStateSync(t *testing.T) {
	openTestDB(t)
	resetEvents(t)
	// 主节点创建事件与全局屏蔽
	settleEvents(sweepDelta{
		newBad:  []pendingNotify{badLink("10.1.0.1", "10.1.0.2")},
		present: present("10.1.0.1|10.1.0.2"),
		now:     time.Now(),
	})
	if _, err := AddGlobalMute("10.1.0.2", "scheduled maintenance", "admin", 60); err != nil {
		t.Fatal(err)
	}
	if !IsGlobalMuted("10.1.0.9", "10.1.0.2") {
		t.Fatal("global mute for target should apply to any source node")
	}
	payload := ExportAlertState()
	if len(payload.Events) != 1 || len(payload.Mutes) != 1 {
		t.Fatalf("unexpected export payload: %+v", payload)
	}

	// 模拟备机清空本地状态后应用同步快照
	g.DLock.Lock()
	g.Db.Exec(`DELETE FROM alert_event`)
	g.Db.Exec(`DELETE FROM global_mute`)
	g.DLock.Unlock()
	resetEvents(t)

	if err := ApplyAlertState(payload); err != nil {
		t.Fatal(err)
	}
	if eventOf("10.1.0.1|10.1.0.2") == "" {
		t.Fatal("standby failed to restore open event after ApplyAlertState")
	}
	if !IsGlobalMuted("10.1.0.9", "10.1.0.2") {
		t.Fatal("standby failed to restore global mute after ApplyAlertState")
	}
}

func TestMailHeaderSanitizeAndHtmlEscape(t *testing.T) {
	if got := sanitizeMailHeader("alert\r\nBcc: evil@x.com"); strings.ContainsAny(got, "\r\n") {
		t.Fatalf("CRLF not stripped: %q", got)
	}
	htmlOut := htmlMail(alertMsg{
		Title:  "<script>alert(1)</script>",
		Link:   "A & B",
		Fields: [][2]string{{"明细", "line1\n<b>x</b>"}},
	}, g.AlertLog{
		Tracert: `[{"Host":"<img src=x onerror=1>","Send":3,"Loss":0,"Avg":1000000,"Wrst":2000000}]`,
	})
	if strings.Contains(htmlOut, "<script>") || strings.Contains(htmlOut, "<img src=x") {
		t.Fatalf("htmlMail did not escape unsafe content: %s", htmlOut)
	}
	if !strings.Contains(htmlOut, "line1<br/>&lt;b&gt;x&lt;/b&gt;") {
		t.Fatalf("expected escaped multiline field in htmlMail: %s", htmlOut)
	}
}

func TestProbeErrorReasonHidesSignedURL(t *testing.T) {
	err := &url.Error{Op: "Get", URL: g.SignURL("http://10.0.0.9:8899/api/alerthealth.json", "tok"), Err: errors.New("no route to host")}
	reason := probeHTTPErrorReason(nil, err)
	if strings.Contains(reason, "sign=") || strings.Contains(reason, "nonce=") || !strings.Contains(reason, "no route to host") {
		t.Fatalf("signed URL leaked or cause lost: %q", reason)
	}
}
