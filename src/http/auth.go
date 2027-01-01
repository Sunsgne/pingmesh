package http

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/cihub/seelog"
	"github.com/zenlenet/pingmesh/src/g"
)

const sessionCookie = "sp_session"
const sessionTTL = 7 * 24 * time.Hour

type Session struct {
	Username string
	Role     string
	Expire   time.Time
}

var (
	sessions     = map[string]*Session{}
	sessionsLock sync.Mutex
)

// 登录暴力破解防护: 同一来源 IP 在窗口内连续失败达到上限后短时锁定。
const (
	loginMaxFails = 8
	loginWindow   = 10 * time.Minute
	loginLockout  = 10 * time.Minute
)

type loginGate struct {
	fails    int
	first    time.Time
	lockedAt time.Time
}

var (
	loginFailsMu sync.Mutex
	loginFails   = map[string]*loginGate{}
)

// loginClientIP 登录/接入限流用的来源: 经本机 nginx 转发时取 X-Real-IP, 否则所有人共用 127.0.0.1 会被一起锁定
func loginClientIP(r *http.Request) string {
	return clientIP(r)
}

// loginBlocked 该来源当前是否处于锁定期
func loginBlocked(ip string) bool {
	loginFailsMu.Lock()
	defer loginFailsMu.Unlock()
	g := loginFails[ip]
	if g == nil {
		return false
	}
	if !g.lockedAt.IsZero() && time.Since(g.lockedAt) < loginLockout {
		return true
	}
	return false
}

func loginRecordFail(ip string) {
	loginFailsMu.Lock()
	defer loginFailsMu.Unlock()
	g := loginFails[ip]
	now := time.Now()
	if g == nil || now.Sub(g.first) > loginWindow {
		loginFails[ip] = &loginGate{fails: 1, first: now}
		return
	}
	g.fails++
	if g.fails >= loginMaxFails {
		g.lockedAt = now
	}
}

func loginRecordSuccess(ip string) {
	loginFailsMu.Lock()
	delete(loginFails, ip)
	loginFailsMu.Unlock()
}

// sessionKey 会话在内存和数据库里只保存令牌摘要, 拿到数据库文件也无法还原出可用的登录 Cookie
func sessionKey(token string) string {
	sum := sha256.Sum256([]byte(token))
	return "h1:" + hex.EncodeToString(sum[:])
}

func newToken() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic("crypto/rand failed: " + err.Error())
	}
	return hex.EncodeToString(b)
}

// loadPersistedSessions 启动时从 SQLite 加载未过期的登录会话，重启/升级不踢用户下线
func loadPersistedSessions() {
	if g.Db == nil {
		return
	}
	now := time.Now()
	nowStr := now.Format("2006-01-02 15:04:05")
	rows, err := g.Db.Query(`SELECT token, username, role, expire FROM sessions WHERE expire > ?`, nowStr)
	if err != nil {
		seelog.Error("[func:loadPersistedSessions] ", err)
		return
	}
	defer rows.Close()
	loaded := 0
	legacy := map[string]string{} // 旧版明文令牌 -> 摘要
	sessionsLock.Lock()
	for rows.Next() {
		var tok, user, role, expStr string
		if rows.Scan(&tok, &user, &role, &expStr) != nil {
			continue
		}
		exp, err := time.ParseInLocation("2006-01-02 15:04:05", expStr, time.Local)
		if err != nil || !exp.After(now) {
			continue
		}
		if !strings.HasPrefix(tok, "h1:") {
			legacy[tok] = sessionKey(tok)
			tok = legacy[tok]
		}
		sessions[tok] = &Session{Username: user, Role: role, Expire: exp}
		loaded++
	}
	sessionsLock.Unlock()
	rows.Close()
	if len(legacy) > 0 {
		g.DLock.Lock()
		for raw, key := range legacy {
			g.Db.Exec(`UPDATE OR REPLACE sessions SET token = ? WHERE token = ?`, key, raw)
		}
		g.DLock.Unlock()
	}
	if loaded > 0 {
		seelog.Info("[func:loadPersistedSessions] restored ", loaded, " active sessions")
	}
}

func persistSession(key string, s *Session) {
	if g.Db == nil || s == nil {
		return
	}
	g.DLock.Lock()
	_, err := g.Db.Exec(`INSERT OR REPLACE INTO sessions(token, username, role, expire) VALUES(?,?,?,?)`,
		key, s.Username, s.Role, s.Expire.Format("2006-01-02 15:04:05"))
	g.DLock.Unlock()
	if err != nil {
		seelog.Error("[func:persistSession] ", err)
	}
}

func deletePersistedSession(key string) {
	if g.Db == nil || key == "" {
		return
	}
	g.DLock.Lock()
	g.Db.Exec(`DELETE FROM sessions WHERE token = ?`, key)
	g.DLock.Unlock()
}

func clearAllPersistedSessions() {
	if g.Db == nil {
		return
	}
	g.DLock.Lock()
	g.Db.Exec(`DELETE FROM sessions`)
	g.DLock.Unlock()
}

// pruneAuthCaches 定期清理过期的登录会话与暴力破解计数，防止长运行进程内存缓增
func pruneAuthCaches() {
	now := time.Now()
	sessionsLock.Lock()
	for tok, s := range sessions {
		if now.After(s.Expire) {
			delete(sessions, tok)
		}
	}
	sessionsLock.Unlock()

	loginFailsMu.Lock()
	for ip, gate := range loginFails {
		lockedExpired := gate.lockedAt.IsZero() || now.Sub(gate.lockedAt) >= loginLockout
		windowExpired := now.Sub(gate.first) > loginWindow
		if lockedExpired && windowExpired {
			delete(loginFails, ip)
		}
	}
	loginFailsMu.Unlock()

	if g.Db != nil {
		g.DLock.Lock()
		g.Db.Exec(`DELETE FROM sessions WHERE expire <= ?`, now.Format("2006-01-02 15:04:05"))
		g.DLock.Unlock()
	}
}

// GetSession 从请求中解析有效会话, 并与数据库角色保持同步(降权立即生效)
func GetSession(r *http.Request) *Session {
	c, err := r.Cookie(sessionCookie)
	if err != nil || c.Value == "" {
		return nil
	}
	key := sessionKey(c.Value)
	sessionsLock.Lock()
	defer sessionsLock.Unlock()
	s, ok := sessions[key]
	if !ok {
		return nil
	}
	if time.Now().After(s.Expire) {
		delete(sessions, key)
		return nil
	}
	// 角色以数据库为准, 防止降权后旧会话仍是管理员
	if u, err := g.GetUser(s.Username); err == nil {
		s.Role = u.Role
	} else {
		// 用户已删除
		delete(sessions, key)
		return nil
	}
	return s
}

// AuthUser 用户级访问: 有效登录会话 或 命中用户IP白名单(兼容旧版)
func AuthUser(r *http.Request) bool {
	if GetSession(r) != nil {
		return true
	}
	if len(g.AuthUserIpMap) > 0 && ipTrustable(r) && AuthUserIp(r.RemoteAddr) {
		return true
	}
	return false
}

// AuthAgent 节点级访问: 互Ping节点间的数据接口调用。
// 携带有效 HMAC 签名直接放行; 开启 Apisign 后强制验签(IP互信不再放行)。
func AuthAgent(r *http.Request) bool {
	r.ParseForm()
	if g.VerifySign(r.URL.Path, r.FormValue("ts"), r.FormValue("nonce"), r.FormValue("sign")) {
		return true
	}
	if g.SignRequired() {
		return false
	}
	// 经本机反向代理转入(来源恒为 127.0.0.1)或带转发头的请求不按 IP 授信
	if !ipTrustable(r) {
		return false
	}
	_, ok := g.AuthAgentIpMap[remoteIP(r)]
	return ok
}

// AgentSigned 请求是否带【有效】节点签名(用于决定是否加密响应 / 下发完整配置)。
// 必须真正验证 HMAC(而非仅凭 enc=1 标记), 否则任意已登录的非管理员用户只要附带 enc=1,
// 即可跳过敏感字段脱敏并套取用集群令牌加密的完整配置(含 OAuth/邮件/Webhook 密钥)。
// 这里用不消费 nonce 的校验, 避免与 AuthAgent 已做的 VerifySign 二次消费同一 nonce。
func AgentSigned(r *http.Request) bool {
	r.ParseForm()
	if r.FormValue("enc") != "1" {
		return false
	}
	return g.VerifySignNoConsume(r.URL.Path, r.FormValue("ts"), r.FormValue("nonce"), r.FormValue("sign"))
}

func lastColon(s string) int {
	for i := len(s) - 1; i >= 0; i-- {
		if s[i] == ':' {
			return i
		}
	}
	return -1
}

// AuthData 数据接口访问: 登录用户 / 白名单IP / 互Ping节点
func AuthData(r *http.Request) bool {
	return AuthUser(r) || AuthAgent(r)
}

// AuthAdmin 管理员访问: 仅登录会话中的 admin 角色(不再把 IP 白名单视为管理员)
func AuthAdmin(r *http.Request) bool {
	s := GetSession(r)
	return s != nil && s.Role == g.RoleAdmin
}

func renderErr(w http.ResponseWriter, info string) {
	RenderJson(w, map[string]string{"status": "false", "info": info})
}

func renderOk(w http.ResponseWriter, extra map[string]interface{}) {
	out := map[string]interface{}{"status": "true"}
	for k, v := range extra {
		out[k] = v
	}
	RenderJson(w, out)
}

func deny(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json; charset=UTF-8")
	w.WriteHeader(http.StatusUnauthorized)
	w.Write([]byte(`{"status":"false","info":"未登录或无权限"}`))
}

// denyFor 在返回 401 前检查是否属于“已通过 HMAC 验签但时钟超窗”，
// 仅对持有正确集群密钥的节点透出诊断头，未认证请求仍返回普通 401。
func denyFor(w http.ResponseWriter, r *http.Request) {
	if r != nil {
		r.ParseForm()
		if st, diff := g.VerifySignDetailNoConsume(r.URL.Path, r.FormValue("ts"), r.FormValue("nonce"), r.FormValue("sign")); st == g.SignClockSkew {
			w.Header().Set("X-PingMesh-Auth-Reason", "clock_skew")
			w.Header().Set("X-PingMesh-Clock-Skew", strconv.FormatInt(diff, 10))
		}
	}
	deny(w)
}

func configAuthRoutes() {

	// 登录页元信息: 默认账号是否仍有效(改掉默认密码后提示自动消失)
	http.HandleFunc("/api/loginmeta.json", func(w http.ResponseWriter, r *http.Request) {
		msOAuth := false
		if g.Cfg.OAuth != nil && (g.Cfg.OAuth["Enabled"] == "1" || strings.EqualFold(g.Cfg.OAuth["Enabled"], "true")) {
			msOAuth = strings.TrimSpace(g.Cfg.OAuth["ClientId"]) != "" && strings.TrimSpace(g.Cfg.OAuth["ClientSecret"]) != ""
		}
		RenderJson(w, map[string]interface{}{
			// 不再公开默认口令是否仍有效: 等于告诉匿名访问者能否用 admin/admin123 登录
			"defaultcreds":    false,
			"brand":           g.Cfg.Brand,
			"microsoft_oauth": msOAuth,
		})
	})

	// 登录
	http.HandleFunc("/api/login.json", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			renderErr(w, "仅支持POST")
			return
		}
		r.ParseForm()
		ip := loginClientIP(r)
		if loginBlocked(ip) {
			seelog.Info("[func:/api/login.json] too many failed attempts from ", ip)
			renderErr(w, "失败次数过多, 请稍后再试(约10分钟)")
			return
		}
		username := r.FormValue("username")
		password := r.FormValue("password")
		if username == "" || password == "" {
			renderErr(w, "用户名或密码不能为空")
			return
		}
		u, err := g.VerifyUser(username, password)
		if err != nil {
			loginRecordFail(ip)
			seelog.Info("[func:/api/login.json] login failed for ", username, " from ", r.RemoteAddr)
			renderErr(w, "用户名或密码错误")
			return
		}
		loginRecordSuccess(ip)
		setSessionCookie(w, r, u.Username, u.Role)
		seelog.Info("[func:/api/login.json] user ", username, " login from ", r.RemoteAddr)
		renderOk(w, map[string]interface{}{"user": u})
	})

	// 登出
	http.HandleFunc("/api/logout.json", func(w http.ResponseWriter, r *http.Request) {
		if c, err := r.Cookie(sessionCookie); err == nil {
			sessionsLock.Lock()
			key := sessionKey(c.Value)
			delete(sessions, key)
			sessionsLock.Unlock()
			deletePersistedSession(key)
		}
		http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: "", Path: "/", MaxAge: -1})
		renderOk(w, nil)
	})

	// 当前登录用户
	http.HandleFunc("/api/whoami.json", func(w http.ResponseWriter, r *http.Request) {
		s := GetSession(r)
		if s == nil {
			if len(g.AuthUserIpMap) > 0 && ipTrustable(r) && AuthUserIp(r.RemoteAddr) {
				// IP 白名单用户没有管理权限(AuthAdmin 只认会话), 如实报只读, 免得界面显示用不了的管理入口
				renderOk(w, map[string]interface{}{"user": g.User{Username: "ip-whitelist", Role: g.RoleViewer}})
				return
			}
			deny(w)
			return
		}
		u, err := g.GetUser(s.Username)
		if err != nil {
			deny(w)
			return
		}
		renderOk(w, map[string]interface{}{"user": u})
	})

	// 用户列表(管理员)
	http.HandleFunc("/api/user/list.json", func(w http.ResponseWriter, r *http.Request) {
		if !AuthAdmin(r) {
			deny(w)
			return
		}
		users, err := g.ListUsers()
		if err != nil {
			renderErr(w, err.Error())
			return
		}
		renderOk(w, map[string]interface{}{"users": users})
	})

	// 创建/更新用户(管理员)
	http.HandleFunc("/api/user/save.json", func(w http.ResponseWriter, r *http.Request) {
		if !AuthAdmin(r) {
			deny(w)
			return
		}
		r.ParseForm()
		username := r.FormValue("username")
		password := r.FormValue("password")
		role := r.FormValue("role")
		if username == "" {
			renderErr(w, "用户名不能为空")
			return
		}
		if _, err := g.GetUser(username); err != nil {
			// 新建用户
			if err := g.CreateUser(username, password, role); err != nil {
				renderErr(w, err.Error())
				return
			}
		} else {
			// 更新已有用户
			if role != "" {
				if s := GetSession(r); s != nil && s.Username == username && role != g.RoleAdmin {
					renderErr(w, "不能降级自己的角色")
					return
				}
				if err := g.UpdateUserRole(username, role); err != nil {
					renderErr(w, err.Error())
					return
				}
				// 角色变更后踢掉该用户其他会话, 强制重新登录拿新角色
				kickUser(username, GetSession(r))
			}
			if password != "" {
				if err := g.UpdateUserPassword(username, password); err != nil {
					renderErr(w, err.Error())
					return
				}
				kickUser(username, GetSession(r))
			}
		}
		renderOk(w, nil)
	})

	// 删除用户(管理员)
	http.HandleFunc("/api/user/delete.json", func(w http.ResponseWriter, r *http.Request) {
		if !AuthAdmin(r) {
			deny(w)
			return
		}
		r.ParseForm()
		username := r.FormValue("username")
		if s := GetSession(r); s != nil && s.Username == username {
			renderErr(w, "不能删除当前登录用户")
			return
		}
		if err := g.DeleteUser(username); err != nil {
			renderErr(w, err.Error())
			return
		}
		kickUser(username, nil)
		renderOk(w, nil)
	})

	// 修改自己的密码
	http.HandleFunc("/api/user/passwd.json", func(w http.ResponseWriter, r *http.Request) {
		s := GetSession(r)
		if s == nil {
			deny(w)
			return
		}
		r.ParseForm()
		oldpassword := r.FormValue("oldpassword")
		password := r.FormValue("password")
		if _, err := g.VerifyUser(s.Username, oldpassword); err != nil {
			renderErr(w, "原密码错误")
			return
		}
		if err := g.UpdateUserPassword(s.Username, password); err != nil {
			renderErr(w, err.Error())
			return
		}
		kickUser(s.Username, s)
		renderOk(w, nil)
	})
}

// kickUser 使某用户的其他会话失效(keep 为保留的会话)
func kickUser(username string, keep *Session) {
	var removed []string
	sessionsLock.Lock()
	for token, s := range sessions {
		if s.Username == username && s != keep {
			delete(sessions, token)
			removed = append(removed, token)
		}
	}
	sessionsLock.Unlock()
	for _, tok := range removed {
		deletePersistedSession(tok)
	}
}
