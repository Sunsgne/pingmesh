package g

import (
	"database/sql"
	"sync"
	"testing"

	_ "modernc.org/sqlite"
)

func TestReplaceUsersRejectsEmptyOrNoAdmin(t *testing.T) {
	db, err := sql.Open("sqlite", "file::memory:?cache=shared")
	if err != nil {
		t.Fatal(err)
	}
	oldDb := Db
	Db = db
	defer func() {
		db.Close()
		Db = oldDb
	}()
	InitUserTable()

	if err := ReplaceUsers([]UserFull{{Username: "admin", Password: "", Role: RoleAdmin}}, 5); err == nil {
		t.Fatal("expected error when password is empty")
	}
	if err := ReplaceUsers([]UserFull{{Username: "viewer1", Password: "hashedpassword", Role: RoleViewer}}, 5); err == nil {
		t.Fatal("expected error when no admin user present")
	}
	// 原有默认 admin 必须安然无恙
	u, err := GetUser("admin")
	if err != nil || u.Role != RoleAdmin {
		t.Fatalf("default admin should survive rejected ReplaceUsers, got u=%+v err=%v", u, err)
	}
}

func TestConfigConcurrentReadWrite(t *testing.T) {
	CfgLock.Lock()
	oldCfg := Cfg
	Cfg = Config{
		Name: "node-a", Addr: "10.0.0.1", Port: 8899, Password: "secret",
		Base:    map[string]int{"Timeout": 5, "Apisign": 1},
		Mode:    map[string]string{"Epoch": "1", "Master": "10.0.0.1:8899"},
		Network: map[string]NetworkMember{"10.0.0.1": {Name: "node-a", Addr: "10.0.0.1", Pingmesh: true}},
	}
	CfgLock.Unlock()
	defer func() {
		CfgLock.Lock()
		Cfg = oldCfg
		CfgLock.Unlock()
	}()

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				_ = SnapshotNetwork()
				_, _ = MarshalConfig()
				_ = MasterList()
				_ = GetPassword()
				_ = GetEpoch()
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for j := 0; j < 50; j++ {
			BumpEpoch()
		}
	}()
	wg.Wait()
}
