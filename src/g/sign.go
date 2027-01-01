package g

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/cihub/seelog"
)

// 节点间 API 安全:
// 1. HMAC-SHA256 请求签名(基于集群接入令牌), 时间戳±300s + nonce 防重放
// 2. 配置同步内容 AES-256-GCM 加密(密钥=SHA256(令牌))
// 开关: Base["Apisign"]=1 时节点间接口强制验签(IP互信不再放行)

const signWindow = 300 // 秒

// SignStatus 细分节点间签名校验结果，用于在已验证 HMAC 真伪的前提下准确识别时钟偏差。
type SignStatus int

const (
	SignOK SignStatus = iota
	SignMissing
	SignBadHMAC
	SignClockSkew
	SignReplay
)

var (
	nonceMu         sync.Mutex
	nonceSeen       = map[string]int64{} // nonce -> 过期时间(unix)
	lastSkewLogMono int64                // 距进程启动的秒数; 用单调时钟, 系统时间回拨不会让告警日志长期静默
	signProcStart   = time.Now()
)

func clusterKey(token string) []byte {
	sum := sha256.Sum256([]byte("zenlenet-pingmesh:" + token))
	return sum[:]
}

func signOf(token, path, ts, nonce string) string {
	mac := hmac.New(sha256.New, clusterKey(token))
	mac.Write([]byte(path + "|" + ts + "|" + nonce))
	return hex.EncodeToString(mac.Sum(nil))
}

func newNonce() string {
	b := make([]byte, 12)
	if _, err := rand.Read(b); err != nil {
		// 极少见: 系统 RNG 失败时退化为纳秒时间填充, 保证 nonce 仍唯一且不可简单预测
		ns := time.Now().UnixNano()
		for i := 0; i < len(b); i++ {
			b[i] = byte(ns >> (uint(i%8) * 8))
		}
	}
	return hex.EncodeToString(b)
}

// SignURL 为节点间请求追加签名参数(ts/nonce/sign)
func SignURL(raw, token string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	nonce := newNonce()
	q := u.Query()
	q.Set("ts", ts)
	q.Set("nonce", nonce)
	q.Set("sign", signOf(token, u.Path, ts, nonce))
	u.RawQuery = q.Encode()
	return u.String()
}

// SignFormFields 为 POST 表单生成签名字段
func SignFormFields(path, token string) map[string]string {
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	nonce := newNonce()
	return map[string]string{
		"ts":    ts,
		"nonce": nonce,
		"sign":  signOf(token, path, ts, nonce),
	}
}

// VerifySignDetailNoConsume 先校验 HMAC 真伪，再检查时间窗口（不消费 nonce）。
// 安全约束：必须先通过 HMAC 校验才返回 SignClockSkew，确保未认证调用方无法探测或触发时钟告警。
// 返回的 skewSec = peer_ts - local_ts（仅在 SignClockSkew 时非零）。
func VerifySignDetailNoConsume(path, ts, nonce, sign string) (SignStatus, int64) {
	if ts == "" || nonce == "" || sign == "" {
		return SignMissing, 0
	}
	tsv, err := strconv.ParseInt(ts, 10, 64)
	if err != nil {
		return SignMissing, 0
	}
	expect := signOf(GetPassword(), path, ts, nonce)
	if !hmac.Equal([]byte(expect), []byte(strings.ToLower(sign))) {
		return SignBadHMAC, 0
	}
	now := time.Now().Unix()
	diff := tsv - now
	if diff < -signWindow || diff > signWindow {
		return SignClockSkew, diff
	}
	return SignOK, 0
}

// VerifySignNoConsume 仅校验时间窗口与 HMAC 真伪, 不消费 nonce(不含防重放)。
// 用于“响应是否加密”这类无副作用的真伪判别, 避免与 AuthAgent 的 VerifySign 二次消费同一 nonce。
func VerifySignNoConsume(path, ts, nonce, sign string) bool {
	st, _ := VerifySignDetailNoConsume(path, ts, nonce, sign)
	return st == SignOK
}

// VerifySignDetail 校验请求签名(含 nonce 防重放)，返回细分状态与时钟偏差秒数。
func VerifySignDetail(path, ts, nonce, sign string) (SignStatus, int64) {
	st, diff := VerifySignDetailNoConsume(path, ts, nonce, sign)
	if st != SignOK {
		if st == SignClockSkew {
			now := time.Now().Unix()
			mono := int64(time.Since(signProcStart)/time.Second) + 31
			prev := atomic.LoadInt64(&lastSkewLogMono)
			if mono-prev >= 30 && atomic.CompareAndSwapInt64(&lastSkewLogMono, prev, mono) {
				seelog.Warnf("[sign] clock skew rejected on %s: peer_ts=%s local_ts=%d diff=%+ds (window=±%ds)", path, ts, now, diff, signWindow)
			}
		}
		return st, diff
	}
	now := time.Now().Unix()
	// nonce 防重放
	nonceMu.Lock()
	defer nonceMu.Unlock()
	if exp, ok := nonceSeen[nonce]; ok && exp > now {
		return SignReplay, 0
	}
	// 定期清理过期 nonce(低阈值清理, 避免内存持续缓增)
	if len(nonceSeen) > 2000 {
		for k, exp := range nonceSeen {
			if exp <= now {
				delete(nonceSeen, k)
			}
		}
	}
	nonceSeen[nonce] = now + signWindow*2
	return SignOK, 0
}

// VerifySign 校验请求签名(query 或 form 中的 ts/nonce/sign), 含 nonce 防重放(单次消费)。
func VerifySign(path, ts, nonce, sign string) bool {
	st, _ := VerifySignDetail(path, ts, nonce, sign)
	return st == SignOK
}

// PruneExpiredNonces 后台定时清理已过期的防重放 nonce
func PruneExpiredNonces() {
	now := time.Now().Unix()
	nonceMu.Lock()
	for k, exp := range nonceSeen {
		if exp <= now {
			delete(nonceSeen, k)
		}
	}
	nonceMu.Unlock()
}

// SignRequired 是否强制节点间验签
func SignRequired() bool {
	return GetBaseInt("Apisign") == 1
}

/* ---------- 配置同步加密 ---------- */

const encPrefix = "ENC1:"

// EncryptPayload AES-256-GCM 加密(输出 ENC1:base64(nonce+ciphertext))
func EncryptPayload(data []byte, token string) (string, error) {
	block, err := aes.NewCipher(clusterKey(token))
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	ct := gcm.Seal(nil, nonce, data, nil)
	return encPrefix + base64.StdEncoding.EncodeToString(append(nonce, ct...)), nil
}

// IsEncryptedPayload 判断响应是否为加密载荷
func IsEncryptedPayload(body []byte) bool {
	return strings.HasPrefix(strings.TrimSpace(string(body)), encPrefix)
}

// DecryptPayload 解密 ENC1: 载荷
func DecryptPayload(body []byte, token string) ([]byte, error) {
	s := strings.TrimSpace(string(body))
	if !strings.HasPrefix(s, encPrefix) {
		return nil, errors.New("not an encrypted payload")
	}
	raw, err := base64.StdEncoding.DecodeString(s[len(encPrefix):])
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(clusterKey(token))
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(raw) < gcm.NonceSize() {
		return nil, errors.New("payload too short")
	}
	return gcm.Open(nil, raw[:gcm.NonceSize()], raw[gcm.NonceSize():], nil)
}
