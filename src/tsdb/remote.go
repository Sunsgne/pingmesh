package tsdb

import (
	"bytes"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// RemoteWriter 可选的异步远端时序库推送(兼容 VictoriaMetrics /api/v1/import/prometheus 等文本导入接口)。
// 采用有界队列 + 后台单协程发送, 远端宕机或变慢时优雅丢弃旧批次, 绝不阻塞本地探测与落盘。

type RemoteWriter struct {
	endpoint string
	token    string
	ch       chan []Point
	stopCh   chan struct{}
	doneCh   chan struct{}
	client   *http.Client

	sent    uint64
	dropped uint64
	errors  uint64
}

func NewRemoteWriter(endpoint, token string) *RemoteWriter {
	rw := &RemoteWriter{
		endpoint: endpoint,
		token:    token,
		ch:       make(chan []Point, 128),
		stopCh:   make(chan struct{}),
		doneCh:   make(chan struct{}),
		client:   &http.Client{Timeout: 5 * time.Second},
	}
	go rw.loop()
	return rw
}

func (rw *RemoteWriter) Enqueue(points []Point) {
	if len(points) == 0 {
		return
	}
	cp := append([]Point(nil), points...)
	select {
	case rw.ch <- cp:
	default:
		atomic.AddUint64(&rw.dropped, uint64(len(cp)))
	}
}

func (rw *RemoteWriter) Close() {
	select {
	case <-rw.stopCh:
	default:
		close(rw.stopCh)
	}
	<-rw.doneCh
}

func (rw *RemoteWriter) loop() {
	defer close(rw.doneCh)
	for {
		select {
		case <-rw.stopCh:
			return
		case batch := <-rw.ch:
			rw.push(batch)
		}
	}
}

func (rw *RemoteWriter) push(batch []Point) {
	var b bytes.Buffer
	for _, p := range batch {
		t := strings.ReplaceAll(p.Target, `"`, `\"`)
		tsMs := strconv.FormatInt(p.Sample.Ts*1000, 10)
		b.WriteString(`pingmesh_tsdb_avg_delay_ms{target="` + t + `"} ` + strconv.FormatFloat(p.Sample.AvgDelay, 'f', -1, 64) + " " + tsMs + "\n")
		b.WriteString(`pingmesh_tsdb_max_delay_ms{target="` + t + `"} ` + strconv.FormatFloat(p.Sample.MaxDelay, 'f', -1, 64) + " " + tsMs + "\n")
		b.WriteString(`pingmesh_tsdb_min_delay_ms{target="` + t + `"} ` + strconv.FormatFloat(p.Sample.MinDelay, 'f', -1, 64) + " " + tsMs + "\n")
		b.WriteString(`pingmesh_tsdb_loss_percent{target="` + t + `"} ` + strconv.FormatFloat(p.Sample.LossPk, 'f', -1, 64) + " " + tsMs + "\n")
		b.WriteString(`pingmesh_tsdb_jitter_ms{target="` + t + `"} ` + strconv.FormatFloat(p.Sample.Jitter, 'f', -1, 64) + " " + tsMs + "\n")
	}
	req, err := http.NewRequest(http.MethodPost, rw.endpoint, &b)
	if err != nil {
		atomic.AddUint64(&rw.errors, 1)
		return
	}
	req.Header.Set("Content-Type", "text/plain; charset=utf-8")
	if rw.token != "" {
		req.Header.Set("Authorization", "Bearer "+rw.token)
	}
	resp, err := rw.client.Do(req)
	if err != nil {
		atomic.AddUint64(&rw.errors, 1)
		return
	}
	_ = resp.Body.Close()
	if resp.StatusCode >= 300 {
		atomic.AddUint64(&rw.errors, 1)
		return
	}
	atomic.AddUint64(&rw.sent, uint64(len(batch)))
}
