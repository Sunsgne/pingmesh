package tsdb

import (
	"bufio"
	"encoding/binary"
	"encoding/hex"
	"hash/crc32"
	"io"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Store 嵌入式时序存储引擎:
//   - 写入: 内存 Head + 追加 WAL(微秒级无锁竞争) → 满 flushThreshold 条或跨天/定期压缩落盘。
//   - 存储: 按天分区目录 <dir>/<YYYYMMDD>/<hex(target)>.tsb, 块内列式压缩 + 预聚合头 + CRC32。
//   - 查询: 跨多周/多月查询跳过不重叠块; 块完全落入单个时间桶时只读 80B 块头、零解压聚合。
//   - 过期: 按天目录 O(1) 删除, 彻底消除 SQLite 大表 DELETE 锁表与 WAL 膨胀风险。

const defaultFlushThreshold = 60 // 约 10 分钟(10s 周期 × 60)

// AggBucket 对齐后的单桶聚合结果(与 /api/ping.json 语义完全一致)。
type AggBucket struct {
	MaxV    float64
	MinV    float64
	SumAvg  float64
	SumLoss float64
	SumJit  float64
	NMax    int
	NMin    int
	NAvg    int
	NLoss   int
	NJit    int
}

// Stats 运行期自观测指标(供 /metrics 暴露)。
type Stats struct {
	Writes      uint64
	WriteErrors uint64
	Reads       uint64
	FastSkips   uint64 // 长周期查询直接命中块头预聚合、跳过解压的次数
	Blocks      int
	Bytes       int64
	HeadSamples int
	LiveFrom    int64
}

type Store struct {
	dir            string
	flushThreshold int

	mu       sync.RWMutex
	head     map[string][]Sample
	walFile  *os.File
	liveFrom int64

	writes      uint64
	writeErrors uint64
	reads       uint64
	fastSkips   uint64

	remote *RemoteWriter
}

var (
	defaultMu    sync.RWMutex
	defaultStore *Store
)

// InitDefault 初始化全局默认 TSDB(位于 <root>/db/tsdb), 并按环境变量启动可选 Remote Write。
func InitDefault(dir string) (*Store, error) {
	s, err := Open(dir)
	if err != nil {
		return nil, err
	}
	if url := strings.TrimSpace(os.Getenv("PINGMESH_TSDB_REMOTE_WRITE")); url != "" {
		s.remote = NewRemoteWriter(url, strings.TrimSpace(os.Getenv("PINGMESH_TSDB_REMOTE_TOKEN")))
	}
	defaultMu.Lock()
	defaultStore = s
	defaultMu.Unlock()
	return s, nil
}

// Default 返回全局默认 TSDB 实例(未初始化返回 nil)。
func Default() *Store {
	defaultMu.RLock()
	s := defaultStore
	defaultMu.RUnlock()
	return s
}

// ReadEnabled 是否允许从 TSDB 读取历史曲线。
// 环境变量 PINGMESH_TSDB_READ:
//   - "off"/"0"/"false": 仅双写, 读仍走 SQLite
//   - 其它(默认 "on"): 当 TSDB 完整覆盖查询起点时走 TSDB, 否则无缝回退 SQLite
func ReadEnabled() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("PINGMESH_TSDB_READ")))
	return v != "off" && v != "0" && v != "false"
}

// Open 打开或创建时序库目录, 回放未刷盘 WAL, 并读取/记录 liveFrom 起点。
func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0755); err != nil {
		return nil, err
	}
	s := &Store{
		dir:            dir,
		flushThreshold: defaultFlushThreshold,
		head:           map[string][]Sample{},
	}
	// 读取或初始化 liveFrom(双写起始时刻: 仅对该时刻之后的查询声明完整覆盖)
	metaPath := filepath.Join(dir, "live_from")
	if b, err := os.ReadFile(metaPath); err == nil {
		if ts, err := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64); err == nil && ts > 0 {
			s.liveFrom = ts
		}
	}
	if s.liveFrom == 0 {
		s.liveFrom = time.Now().Unix()
		_ = os.WriteFile(metaPath, []byte(strconv.FormatInt(s.liveFrom, 10)), 0644)
	}
	if err := s.replayWAL(); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(dir, "wal.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)
	if err != nil {
		return nil, err
	}
	s.walFile = f
	s.reconcileReplay()
	return s, nil
}

// LiveFrom 返回 TSDB 开始连续采集的 Unix 秒。
func (s *Store) LiveFrom() int64 {
	s.mu.RLock()
	lf := s.liveFrom
	s.mu.RUnlock()
	return lf
}

// Covers 报告 TSDB 是否完整覆盖从 startTs 开始的查询范围。
func (s *Store) Covers(startTs int64) bool {
	lf := s.LiveFrom()
	return lf > 0 && startTs >= lf
}

// SetLiveFromForTest 仅用于单测覆盖起始时刻。
func (s *Store) SetLiveFrom(ts int64) {
	s.mu.Lock()
	s.liveFrom = ts
	s.mu.Unlock()
}

// WAL 帧格式: [len(4) | crc32(4) | targetLen(2) | target | ts(8) | max(8) | min(8) | avg(8) | loss(8) | jit(8)]
func encodeWALRecord(target string, pt Sample) []byte {
	bodyLen := 2 + len(target) + 48
	buf := make([]byte, 8+bodyLen)
	binary.LittleEndian.PutUint32(buf[0:4], uint32(bodyLen))
	binary.LittleEndian.PutUint16(buf[8:10], uint16(len(target)))
	copy(buf[10:10+len(target)], target)
	off := 10 + len(target)
	binary.LittleEndian.PutUint64(buf[off:off+8], uint64(pt.Ts))
	binary.LittleEndian.PutUint64(buf[off+8:off+16], math.Float64bits(pt.MaxDelay))
	binary.LittleEndian.PutUint64(buf[off+16:off+24], math.Float64bits(pt.MinDelay))
	binary.LittleEndian.PutUint64(buf[off+24:off+32], math.Float64bits(pt.AvgDelay))
	binary.LittleEndian.PutUint64(buf[off+32:off+40], math.Float64bits(pt.LossPk))
	binary.LittleEndian.PutUint64(buf[off+40:off+48], math.Float64bits(pt.Jitter))
	binary.LittleEndian.PutUint32(buf[4:8], crc32.ChecksumIEEE(buf[8:]))
	return buf
}

func (s *Store) replayWAL() error {
	p := filepath.Join(s.dir, "wal.log")
	f, err := os.Open(p)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()
	r := bufio.NewReaderSize(f, 64<<10)
	var hdr [8]byte
	for {
		if _, err := io.ReadFull(r, hdr[:]); err != nil {
			// 正常 EOF 或崩溃导致的尾帧截断: 安全停止
			return nil
		}
		bodyLen := binary.LittleEndian.Uint32(hdr[0:4])
		wantCRC := binary.LittleEndian.Uint32(hdr[4:8])
		if bodyLen < 50 || bodyLen > 1024 {
			return nil
		}
		body := make([]byte, bodyLen)
		if _, err := io.ReadFull(r, body); err != nil {
			return nil
		}
		if crc32.ChecksumIEEE(body) != wantCRC {
			return nil
		}
		tLen := int(binary.LittleEndian.Uint16(body[0:2]))
		if 2+tLen+48 != int(bodyLen) {
			return nil
		}
		target := string(body[2 : 2+tLen])
		off := 2 + tLen
		pt := Sample{
			Ts:       int64(binary.LittleEndian.Uint64(body[off : off+8])),
			MaxDelay: math.Float64frombits(binary.LittleEndian.Uint64(body[off+8 : off+16])),
			MinDelay: math.Float64frombits(binary.LittleEndian.Uint64(body[off+16 : off+24])),
			AvgDelay: math.Float64frombits(binary.LittleEndian.Uint64(body[off+24 : off+32])),
			LossPk:   math.Float64frombits(binary.LittleEndian.Uint64(body[off+32 : off+40])),
			Jitter:   math.Float64frombits(binary.LittleEndian.Uint64(body[off+40 : off+48])),
		}
		s.head[target] = append(s.head[target], pt)
	}
}

// Point 批量写入接口的单个目标样本。
type Point struct {
	Target string
	Sample Sample
}

// AppendBatch 写入一轮探测结果(双写热路径): 一次写 WAL + 更新内存 Head,
// 达到刷盘阈值或跨天时自动压缩落盘, 并异步投递到可选 Remote Write。
func (s *Store) AppendBatch(points []Point) error {
	if len(points) == 0 {
		return nil
	}
	var walBuf []byte
	for _, p := range points {
		walBuf = append(walBuf, encodeWALRecord(p.Target, p.Sample)...)
	}

	s.mu.Lock()
	var writeErr error
	if s.walFile != nil {
		if _, err := s.walFile.Write(walBuf); err != nil {
			writeErr = err
		}
	}
	needFlushAll := false
	for _, p := range points {
		list := s.head[p.Target]
		// 同时间戳去重(防止重叠周期重复写入)
		if n := len(list); n > 0 && list[n-1].Ts == p.Sample.Ts {
			continue
		}
		list = append(list, p.Sample)
		s.head[p.Target] = list
		if len(list) >= s.flushThreshold {
			needFlushAll = true
		}
	}
	if needFlushAll {
		if err := s.flushLocked(); err != nil && writeErr == nil {
			writeErr = err
		}
	}
	s.mu.Unlock()

	if writeErr != nil {
		atomic.AddUint64(&s.writeErrors, 1)
	} else {
		atomic.AddUint64(&s.writes, uint64(len(points)))
	}
	if s.remote != nil {
		s.remote.Enqueue(points)
	}
	return writeErr
}

// Flush 主动将内存 Head 压缩刷盘并截断 WAL。
func (s *Store) Flush() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.flushLocked()
}

func dayKey(ts int64) string {
	return time.Unix(ts, 0).In(time.Local).Format("20060102")
}

func targetFileName(target string) string {
	return hex.EncodeToString([]byte(target)) + ".tsb"
}

func sortDedup(list []Sample) []Sample {
	sort.Slice(list, func(i, j int) bool { return list[i].Ts < list[j].Ts })
	out := list[:0]
	for _, pt := range list {
		if len(out) > 0 && out[len(out)-1].Ts == pt.Ts {
			continue
		}
		out = append(out, pt)
	}
	return out
}

// flushLocked 把 Head 压缩落盘。已写成功的日期立即从 Head 移除, 失败的留待下次重试, 两边不会同时计数。
func (s *Store) flushLocked() error {
	var firstErr error
	for target, list := range s.head {
		// 按本地日期分组, 确保每个块都严格归属单天目录
		byDay := map[string][]Sample{}
		for _, pt := range sortDedup(list) {
			dk := dayKey(pt.Ts)
			byDay[dk] = append(byDay[dk], pt)
		}
		var remain []Sample
		for dk, pts := range byDay {
			if err := s.appendBlock(dk, target, pts); err != nil {
				remain = append(remain, pts...)
				if firstErr == nil {
					firstErr = err
				}
			}
		}
		if len(remain) == 0 {
			delete(s.head, target)
		} else {
			s.head[target] = sortDedup(remain)
		}
	}
	if firstErr != nil {
		return firstErr // WAL 保留: 重启回放时会跳过已落盘的样本
	}
	if s.walFile != nil {
		return s.walFile.Truncate(0) // 以 O_APPEND 打开, 截断后从头续写, 无需重新打开
	}
	return nil
}

// appendBlock 追加一个压缩块; 写入失败时把文件截回原长度, 否则半个块会挡住后面所有块的读取
func (s *Store) appendBlock(day, target string, pts []Sample) error {
	dir := filepath.Join(s.dir, day)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	frame, _, err := encodeChunk(pts)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(dir, targetFileName(target)), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)
	if err != nil {
		return err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return err
	}
	if _, err := f.Write(frame); err != nil {
		_ = f.Truncate(fi.Size())
		return err
	}
	return nil
}

// reconcileReplay 启动回放 WAL 后执行: 截掉崩溃留下的半个块, 并去掉已经落盘的样本
func (s *Store) reconcileReplay() {
	for target, list := range s.head {
		onDisk := map[int64]bool{}
		seenDay := map[string]bool{}
		for _, pt := range list {
			dk := dayKey(pt.Ts)
			if seenDay[dk] {
				continue
			}
			seenDay[dk] = true
			fp := filepath.Join(s.dir, dk, targetFileName(target))
			repairTail(fp)
			pts, err := readBlockFile(fp, math.MinInt64, math.MaxInt64)
			if err != nil {
				continue
			}
			for _, d := range pts {
				onDisk[d.Ts] = true
			}
		}
		keep := list[:0]
		for _, pt := range list {
			if !onDisk[pt.Ts] {
				keep = append(keep, pt)
			}
		}
		if len(keep) == 0 {
			delete(s.head, target)
		} else {
			s.head[target] = keep
		}
	}
}

func repairTail(path string) {
	data, err := os.ReadFile(path)
	if err != nil {
		return
	}
	off := 0
	for off+chunkHeaderSize <= len(data) {
		hdr, err := decodeChunkHeader(data[off : off+chunkHeaderSize])
		if err != nil {
			break
		}
		next := off + chunkHeaderSize + int(hdr.PayloadLen)
		if next > len(data) {
			break
		}
		off = next
	}
	if off < len(data) {
		_ = os.Truncate(path, int64(off))
	}
}

// Close 刷盘并关闭文件句柄及异步远程写。
func (s *Store) Close() error {
	if s.remote != nil {
		s.remote.Close()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	err := s.flushLocked()
	if s.walFile != nil {
		_ = s.walFile.Close()
		s.walFile = nil
	}
	return err
}

// dayKeysInRange 区间内实际存在的日期目录。只列已有目录, 起止时间跨度再大也不会放大开销。
func (s *Store) dayKeysInRange(startTs, endTs int64) []string {
	if endTs < startTs {
		return nil
	}
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return nil
	}
	var keys []string
	for _, e := range entries {
		if !e.IsDir() || len(e.Name()) != 8 {
			continue
		}
		day, err := time.ParseInLocation("20060102", e.Name(), time.Local)
		if err != nil || day.Unix() > endTs || day.AddDate(0, 0, 1).Unix() <= startTs {
			continue
		}
		keys = append(keys, e.Name())
	}
	return keys
}

// Query 查询指定目标在 [startTs, endTs] 内的原始样本(已按时间排序去重)。
// 全程持有 RLock 防止与 Flush 并发时遗漏刚刷盘的 Head 样本或读到半写块帧。
func (s *Store) Query(target string, startTs, endTs int64) ([]Sample, error) {
	atomic.AddUint64(&s.reads, 1)
	s.mu.RLock()
	var out []Sample
	fname := targetFileName(target)
	for _, dk := range s.dayKeysInRange(startTs, endTs) {
		fp := filepath.Join(s.dir, dk, fname)
		pts, err := readBlockFile(fp, startTs, endTs)
		if err != nil {
			continue
		}
		out = append(out, pts...)
	}
	for _, pt := range s.head[target] {
		if pt.Ts >= startTs && pt.Ts <= endTs {
			out = append(out, pt)
		}
	}
	s.mu.RUnlock()

	sort.Slice(out, func(i, j int) bool { return out[i].Ts < out[j].Ts })
	dedup := out[:0]
	for _, pt := range out {
		if len(dedup) > 0 && dedup[len(dedup)-1].Ts == pt.Ts {
			continue
		}
		dedup = append(dedup, pt)
	}
	return dedup, nil
}

func readBlockFile(path string, startTs, endTs int64) ([]Sample, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var out []Sample
	off := 0
	for off+chunkHeaderSize <= len(data) {
		hdr, err := decodeChunkHeader(data[off : off+chunkHeaderSize])
		if err != nil {
			break
		}
		next := off + chunkHeaderSize + int(hdr.PayloadLen)
		if next > len(data) {
			break
		}
		if hdr.MaxTs >= startTs && hdr.MinTs <= endTs {
			pts, err := decodeChunkPayload(hdr, data[off+chunkHeaderSize:next])
			if err == nil {
				for _, pt := range pts {
					if pt.Ts >= startTs && pt.Ts <= endTs {
						out = append(out, pt)
					}
				}
			}
		}
		off = next
	}
	return out, nil
}

// QueryAgg 直接按对齐时间桶聚合 [startTs, endTs](步长 stepSec)。
// 核心优化: 若整个块的时间跨度完全落入单个时间桶且该块严格在 [startTs, endTs] 内,
// 直接累加 80 字节块头预聚合值、跳过 flate 解压! (长周期 7d/30d/1y 查询可达亚毫秒级)
func (s *Store) QueryAgg(target string, startTs, endTs, stepSec int64) ([]AggBucket, int, error) {
	atomic.AddUint64(&s.reads, 1)
	if stepSec <= 0 {
		stepSec = 10
	}
	cnt := int((endTs-startTs)/stepSec) + 1
	if cnt < 1 {
		cnt = 1
	}
	aggs := make([]AggBucket, cnt)
	totalPts := 0

	addSample := func(pt Sample) {
		if pt.Ts < startTs || pt.Ts > endTs {
			return
		}
		aligned := (pt.Ts / stepSec) * stepSec
		idx := int((aligned - startTs) / stepSec)
		if idx < 0 || idx >= cnt {
			return
		}
		a := &aggs[idx]
		totalPts++
		fullLoss := pt.LossPk >= 100
		if !fullLoss {
			if a.NMax == 0 || pt.MaxDelay > a.MaxV {
				a.MaxV = pt.MaxDelay
			}
			a.NMax++
			minV := pt.MinDelay
			if minV < 0 {
				minV = 0
			}
			if a.NMin == 0 || minV < a.MinV {
				a.MinV = minV
			}
			a.NMin++
			a.SumAvg += pt.AvgDelay
			a.NAvg++
		}
		a.SumLoss += pt.LossPk
		a.NLoss++
		a.SumJit += pt.Jitter
		a.NJit++
	}

	// 全程持有 RLock 防止与 Flush 并发导致漏读或读到半写块帧
	s.mu.RLock()
	defer s.mu.RUnlock()

	fname := targetFileName(target)
	for _, dk := range s.dayKeysInRange(startTs, endTs) {
		data, err := os.ReadFile(filepath.Join(s.dir, dk, fname))
		if err != nil {
			continue
		}
		off := 0
		for off+chunkHeaderSize <= len(data) {
			hdr, err := decodeChunkHeader(data[off : off+chunkHeaderSize])
			if err != nil {
				break
			}
			next := off + chunkHeaderSize + int(hdr.PayloadLen)
			if next > len(data) {
				break
			}
			if hdr.MaxTs >= startTs && hdr.MinTs <= endTs {
				idxMin := int(((hdr.MinTs/stepSec)*stepSec - startTs) / stepSec)
				idxMax := int(((hdr.MaxTs/stepSec)*stepSec - startTs) / stepSec)
				// 零解压快路径: 整个块完全落入同一个查询桶且未跨查询边界
				if hdr.MinTs >= startTs && hdr.MaxTs <= endTs && idxMin == idxMax && idxMin >= 0 && idxMin < cnt {
					a := &aggs[idxMin]
					if hdr.NOK > 0 {
						if !math.IsNaN(hdr.MaxMax) {
							if a.NMax == 0 || hdr.MaxMax > a.MaxV {
								a.MaxV = hdr.MaxMax
							}
							a.NMax += int(hdr.NOK)
						}
						if !math.IsNaN(hdr.MinMin) {
							if a.NMin == 0 || hdr.MinMin < a.MinV {
								a.MinV = hdr.MinMin
							}
							a.NMin += int(hdr.NOK)
						}
						a.SumAvg += hdr.SumAvg
						a.NAvg += int(hdr.NOK)
					}
					a.SumLoss += hdr.SumLoss
					a.NLoss += int(hdr.Count)
					a.SumJit += hdr.SumJit
					a.NJit += int(hdr.Count)
					totalPts += int(hdr.Count)
					atomic.AddUint64(&s.fastSkips, 1)
				} else {
					pts, err := decodeChunkPayload(hdr, data[off+chunkHeaderSize:next])
					if err == nil {
						for _, pt := range pts {
							addSample(pt)
						}
					}
				}
			}
			off = next
		}
	}

	for _, pt := range s.head[target] {
		addSample(pt)
	}

	return aggs, totalPts, nil
}

// Prune O(1) 删除超过 keepDays 天的日期目录(无锁表、无碎片), 并同步推进 liveFrom 避免误判覆盖。
func (s *Store) Prune(keepDays int) (removedDirs int, err error) {
	if keepDays <= 0 {
		return 0, nil
	}
	nowLocal := time.Now().In(time.Local)
	cutDay := time.Date(nowLocal.Year(), nowLocal.Month(), nowLocal.Day(), 0, 0, 0, 0, time.Local).AddDate(0, 0, -keepDays)
	cut := cutDay.Format("20060102")
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return 0, err
	}
	for _, e := range entries {
		if !e.IsDir() || len(e.Name()) != 8 {
			continue
		}
		if _, err := strconv.Atoi(e.Name()); err != nil {
			continue
		}
		if e.Name() < cut {
			if rerr := os.RemoveAll(filepath.Join(s.dir, e.Name())); rerr == nil {
				removedDirs++
			}
		}
	}
	if removedDirs > 0 {
		cutTs := cutDay.Unix()
		s.mu.Lock()
		if cutTs > s.liveFrom {
			s.liveFrom = cutTs
			_ = os.WriteFile(filepath.Join(s.dir, "live_from"), []byte(strconv.FormatInt(s.liveFrom, 10)), 0644)
		}
		s.mu.Unlock()
	}
	return removedDirs, nil
}

// Stats 汇总当前时序库磁盘与内存状态。
func (s *Store) Stats() Stats {
	s.mu.RLock()
	headN := 0
	for _, list := range s.head {
		headN += len(list)
	}
	lf := s.liveFrom
	s.mu.RUnlock()

	blocks := 0
	var totalBytes int64
	if entries, err := os.ReadDir(s.dir); err == nil {
		for _, e := range entries {
			if e.IsDir() {
				if files, err := os.ReadDir(filepath.Join(s.dir, e.Name())); err == nil {
					for _, f := range files {
						if strings.HasSuffix(f.Name(), ".tsb") {
							blocks++
							if fi, err := f.Info(); err == nil {
								totalBytes += fi.Size()
							}
						}
					}
				}
			} else if fi, err := e.Info(); err == nil {
				totalBytes += fi.Size()
			}
		}
	}
	return Stats{
		Writes:      atomic.LoadUint64(&s.writes),
		WriteErrors: atomic.LoadUint64(&s.writeErrors),
		Reads:       atomic.LoadUint64(&s.reads),
		FastSkips:   atomic.LoadUint64(&s.fastSkips),
		Blocks:      blocks,
		Bytes:       totalBytes,
		HeadSamples: headN,
		LiveFrom:    lf,
	}
}
