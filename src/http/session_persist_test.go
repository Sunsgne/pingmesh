package http

import (
	"database/sql"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/zenlenet/pingmesh/src/g"
	_ "modernc.org/sqlite"
)

func TestSessionPersistsAcrossRestart(t *testing.T) {
	db, err := sql.Open("sqlite", "file::memory:?cache=shared")
	if err != nil {
		t.Fatal(err)
	}
	oldDb := g.Db
	g.Db = db
	g.InitDbSchema()
	g.InitUserTable()
	defer func() {
		sessionsLock.Lock()
		sessions = map[string]*Session{}
		sessionsLock.Unlock()
		db.Close()
		g.Db = oldDb
	}()

	req := httptest.NewRequest("POST", "http://127.0.0.1:8899/api/login.json", nil)
	rec := httptest.NewRecorder()
	setSessionCookie(rec, req, "admin", g.RoleAdmin)
	cookies := rec.Result().Cookies()
	if len(cookies) == 0 || cookies[0].Value == "" {
		t.Fatal("expected session cookie")
	}
	tok := cookies[0].Value

	var raw int
	db.QueryRow(`SELECT count(1) FROM sessions WHERE token = ?`, tok).Scan(&raw)
	if raw != 0 {
		t.Fatal("raw session token must not be stored")
	}
	// 旧版明文会话升级后仍可用, 并改存为摘要
	db.Exec(`UPDATE sessions SET token = ?`, tok)

	// 模拟进程重启：清空内存会话，再从 SQLite 恢复
	sessionsLock.Lock()
	sessions = map[string]*Session{}
	sessionsLock.Unlock()
	loadPersistedSessions()

	req2 := httptest.NewRequest("GET", "http://127.0.0.1:8899/api/whoami.json", nil)
	req2.AddCookie(cookies[0])
	s := GetSession(req2)
	if s == nil || s.Username != "admin" || s.Role != g.RoleAdmin {
		t.Fatalf("session not restored after restart: %+v", s)
	}

	db.QueryRow(`SELECT count(1) FROM sessions WHERE token = ?`, tok).Scan(&raw)
	if raw != 0 {
		t.Fatal("legacy raw token not migrated")
	}

	// 踢出会话后内存和库里都应清除
	kickUser("admin", nil)
	sessionsLock.Lock()
	_, inMem := sessions[sessionKey(tok)]
	sessionsLock.Unlock()
	if inMem {
		t.Fatal("kicked session still in memory")
	}
	var cnt int
	db.QueryRow(`SELECT count(1) FROM sessions WHERE token IN (?, ?)`, tok, sessionKey(tok)).Scan(&cnt)
	if cnt != 0 {
		t.Fatalf("kicked session still in sqlite, cnt=%d", cnt)
	}

	// 过期会话在 pruneAuthCaches 后被清理
	persistSession("expired-tok", &Session{Username: "admin", Role: g.RoleAdmin, Expire: time.Now().Add(-time.Hour)})
	pruneAuthCaches()
	db.QueryRow(`SELECT count(1) FROM sessions WHERE token = 'expired-tok'`).Scan(&cnt)
	if cnt != 0 {
		t.Fatalf("expired session not pruned, cnt=%d", cnt)
	}
}
