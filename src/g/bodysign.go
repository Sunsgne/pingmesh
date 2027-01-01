package g

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/url"
)

// 选主 RPC 的报文签名。
//
// URL 上的 ts/nonce/sign 只证明"调用方持有集群令牌", 不覆盖报文内容; 选主的任期、主节点和租约都在报文里,
// 又走明文 HTTP, 因此单独对请求体和响应体签名, 并绑定同一个 nonce, 使报文不能被改写或挪用到另一次调用。

const (
	BodySignParam  = "bsign"
	BodySignHeader = "X-PingMesh-Body-Sign"
)

func bodySignOf(token, kind, path, nonce string, body []byte) string {
	sum := sha256.Sum256(body)
	mac := hmac.New(sha256.New, clusterKey(token))
	mac.Write([]byte(kind + "|" + path + "|" + nonce + "|" + hex.EncodeToString(sum[:])))
	return hex.EncodeToString(mac.Sum(nil))
}

// SignURLWithBody 在 SignURL 基础上附加请求体签名, 返回 URL 和本次 nonce(用于核对响应签名)
func SignURLWithBody(raw, token string, body []byte) (signed, nonce string) {
	u, err := url.Parse(SignURL(raw, token))
	if err != nil {
		return raw, ""
	}
	q := u.Query()
	nonce = q.Get("nonce")
	q.Set(BodySignParam, bodySignOf(token, "req", u.Path, nonce, body))
	u.RawQuery = q.Encode()
	return u.String(), nonce
}

func VerifyRequestBody(path, nonce, sign string, body []byte) bool {
	return hmac.Equal([]byte(sign), []byte(bodySignOf(GetPassword(), "req", path, nonce, body)))
}

func SignResponseBody(path, nonce string, body []byte) string {
	return bodySignOf(GetPassword(), "resp", path, nonce, body)
}

func VerifyResponseBody(path, nonce, sign string, body []byte) bool {
	return hmac.Equal([]byte(sign), []byte(bodySignOf(GetPassword(), "resp", path, nonce, body)))
}

// RedactURLError 去掉 *url.Error 携带的完整请求地址: 节点间地址带签名参数, 不能写进日志或通知
func RedactURLError(err error) error {
	var ue *url.Error
	if errors.As(err, &ue) && ue.Err != nil {
		return ue.Err
	}
	return err
}
