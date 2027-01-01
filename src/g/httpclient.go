package g

import (
	"net"
	"net/http"
	"time"
)

// SharedTransport 节点间通信与代理转发共享的连接池，避免高扇出下频繁新建 TCP 短连接。
var SharedTransport = &http.Transport{
	Proxy: http.ProxyFromEnvironment,
	DialContext: (&net.Dialer{
		Timeout:   5 * time.Second,
		KeepAlive: 30 * time.Second,
	}).DialContext,
	ForceAttemptHTTP2:     true,
	MaxIdleConns:          128,
	MaxIdleConnsPerHost:   32,
	IdleConnTimeout:       90 * time.Second,
	TLSHandshakeTimeout:   8 * time.Second,
	ExpectContinueTimeout: 1 * time.Second,
}

// NewPeerClient 节点间请求专用: 不跟随跳转, 否则成员节点可以把请求引向本机或云元数据地址。
func NewPeerClient(timeout time.Duration) *http.Client {
	c := NewHTTPClient(timeout)
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return c
}

// NewHTTPClient 返回复用共享连接池的 HTTP 客户端。
func NewHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout:   timeout,
		Transport: SharedTransport,
	}
}
