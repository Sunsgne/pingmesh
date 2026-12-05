package tsdb

import (
	"bytes"
	"compress/flate"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"io"
	"math"
)

// 块帧格式(PMTS v1, 顺序追加到按天按目标分区的 .tsb 文件):
//   [0..4)    magic      = "PMTS"
//   [4]       version    = 1
//   [5..8)    reserved   = 0
//   [8..16)   minTs      int64  (chunk 内最小 Unix 秒)
//   [16..24)  maxTs      int64  (chunk 内最大 Unix 秒)
//   [24..28)  count      uint32 (样本总数)
//   [28..32)  nOK        uint32 (非全丢包样本数, losspk < 100)
//   [32..40)  sumAvg     float64(非全丢包 avgdelay 总和)
//   [40..48)  maxMax     float64(非全丢包最大 maxdelay, nOK==0 为 NaN)
//   [48..56)  minMin     float64(非全丢包最小 mindelay, nOK==0 为 NaN)
//   [56..64)  sumLoss    float64(全部样本 losspk 总和)
//   [64..72)  sumJit     float64(全部样本 jitter 总和)
//   [72..76)  payloadLen uint32 (压缩后列式数据字节数)
//   [76..80)  crc32      uint32 (IEEE CRC32 of payload)
//   [80..)    payload    flate 压缩后的列式编码:
//                        timestamps(delta-of-delta zigzag varint) +
//                        avg/min/max/loss/jitter(各列相邻 XOR 的 uint64, 压缩率 10~20x 且零精度损失)

const (
	chunkHeaderSize = 80
	chunkVersion    = 1
)

var (
	chunkMagic    = [4]byte{'P', 'M', 'T', 'S'}
	errBadMagic   = errors.New("tsdb: invalid chunk magic")
	errBadVersion = errors.New("tsdb: unsupported chunk version")
	errBadCRC     = errors.New("tsdb: chunk crc32 mismatch")
	errTruncated  = errors.New("tsdb: truncated chunk")
)

// Sample 一条单目标探测时序点。
type Sample struct {
	Ts       int64
	MaxDelay float64
	MinDelay float64
	AvgDelay float64
	LossPk   float64
	Jitter   float64
}

// ChunkHeader 块头(含时间边界与预聚合摘要, 长周期查询可跳过解压直接累加)。
type ChunkHeader struct {
	MinTs      int64
	MaxTs      int64
	Count      uint32
	NOK        uint32
	SumAvg     float64
	MaxMax     float64
	MinMin     float64
	SumLoss    float64
	SumJit     float64
	PayloadLen uint32
	CRC32      uint32
}

// encodeChunk 将已按 Ts 升序排列的样本编码为带预聚合头 + CRC32 的压缩块帧。
func encodeChunk(samples []Sample) ([]byte, ChunkHeader, error) {
	if len(samples) == 0 {
		return nil, ChunkHeader{}, errors.New("tsdb: empty chunk")
	}
	hdr := ChunkHeader{
		MinTs:  samples[0].Ts,
		MaxTs:  samples[len(samples)-1].Ts,
		Count:  uint32(len(samples)),
		MaxMax: math.NaN(),
		MinMin: math.NaN(),
	}
	for _, s := range samples {
		if s.Ts < hdr.MinTs {
			hdr.MinTs = s.Ts
		}
		if s.Ts > hdr.MaxTs {
			hdr.MaxTs = s.Ts
		}
		hdr.SumLoss += s.LossPk
		hdr.SumJit += s.Jitter
		if s.LossPk < 100 {
			hdr.NOK++
			hdr.SumAvg += s.AvgDelay
			if math.IsNaN(hdr.MaxMax) || s.MaxDelay > hdr.MaxMax {
				hdr.MaxMax = s.MaxDelay
			}
			minV := s.MinDelay
			if minV < 0 {
				minV = 0
			}
			if math.IsNaN(hdr.MinMin) || minV < hdr.MinMin {
				hdr.MinMin = minV
			}
		}
	}

	// 列式编码: 同类指标相邻存放 + delta-of-delta / XOR 差分, 极大提升 flate 压缩比
	var raw bytes.Buffer
	raw.Grow(len(samples) * 32)
	var tmp [binary.MaxVarintLen64]byte

	// 1) 时间戳列: 首值 + 首增量 + 后续二阶差分(delta-of-delta), 等间隔 10s 序列几乎全为 0
	var prevTs, prevDelta int64
	for i, s := range samples {
		var v int64
		switch i {
		case 0:
			v = s.Ts
		case 1:
			prevDelta = s.Ts - prevTs
			v = prevDelta
		default:
			d := s.Ts - prevTs
			v = d - prevDelta
			prevDelta = d
		}
		prevTs = s.Ts
		n := binary.PutVarint(tmp[:], v)
		raw.Write(tmp[:n])
	}

	// 2) 五个浮点列: 相邻 IEEE-754 uint64 XOR(完全无损, 相近 RTT 高位全 0)
	writeFloatCol := func(get func(Sample) float64) {
		var prev uint64
		var b [8]byte
		for _, s := range samples {
			cur := math.Float64bits(get(s))
			binary.LittleEndian.PutUint64(b[:], cur^prev)
			raw.Write(b[:])
			prev = cur
		}
	}
	writeFloatCol(func(s Sample) float64 { return s.MaxDelay })
	writeFloatCol(func(s Sample) float64 { return s.MinDelay })
	writeFloatCol(func(s Sample) float64 { return s.AvgDelay })
	writeFloatCol(func(s Sample) float64 { return s.LossPk })
	writeFloatCol(func(s Sample) float64 { return s.Jitter })

	var comp bytes.Buffer
	w, err := flate.NewWriter(&comp, flate.DefaultCompression)
	if err != nil {
		return nil, ChunkHeader{}, err
	}
	if _, err := w.Write(raw.Bytes()); err != nil {
		return nil, ChunkHeader{}, err
	}
	if err := w.Close(); err != nil {
		return nil, ChunkHeader{}, err
	}

	payload := comp.Bytes()
	hdr.PayloadLen = uint32(len(payload))
	hdr.CRC32 = crc32.ChecksumIEEE(payload)

	frame := make([]byte, chunkHeaderSize+len(payload))
	copy(frame[0:4], chunkMagic[:])
	frame[4] = chunkVersion
	binary.LittleEndian.PutUint64(frame[8:16], uint64(hdr.MinTs))
	binary.LittleEndian.PutUint64(frame[16:24], uint64(hdr.MaxTs))
	binary.LittleEndian.PutUint32(frame[24:28], hdr.Count)
	binary.LittleEndian.PutUint32(frame[28:32], hdr.NOK)
	binary.LittleEndian.PutUint64(frame[32:40], math.Float64bits(hdr.SumAvg))
	binary.LittleEndian.PutUint64(frame[40:48], math.Float64bits(hdr.MaxMax))
	binary.LittleEndian.PutUint64(frame[48:56], math.Float64bits(hdr.MinMin))
	binary.LittleEndian.PutUint64(frame[56:64], math.Float64bits(hdr.SumLoss))
	binary.LittleEndian.PutUint64(frame[64:72], math.Float64bits(hdr.SumJit))
	binary.LittleEndian.PutUint32(frame[72:76], hdr.PayloadLen)
	binary.LittleEndian.PutUint32(frame[76:80], hdr.CRC32)
	copy(frame[chunkHeaderSize:], payload)
	return frame, hdr, nil
}

func decodeChunkHeader(b []byte) (ChunkHeader, error) {
	if len(b) < chunkHeaderSize {
		return ChunkHeader{}, errTruncated
	}
	if b[0] != chunkMagic[0] || b[1] != chunkMagic[1] || b[2] != chunkMagic[2] || b[3] != chunkMagic[3] {
		return ChunkHeader{}, errBadMagic
	}
	if b[4] != chunkVersion {
		return ChunkHeader{}, errBadVersion
	}
	return ChunkHeader{
		MinTs:      int64(binary.LittleEndian.Uint64(b[8:16])),
		MaxTs:      int64(binary.LittleEndian.Uint64(b[16:24])),
		Count:      binary.LittleEndian.Uint32(b[24:28]),
		NOK:        binary.LittleEndian.Uint32(b[28:32]),
		SumAvg:     math.Float64frombits(binary.LittleEndian.Uint64(b[32:40])),
		MaxMax:     math.Float64frombits(binary.LittleEndian.Uint64(b[40:48])),
		MinMin:     math.Float64frombits(binary.LittleEndian.Uint64(b[48:56])),
		SumLoss:    math.Float64frombits(binary.LittleEndian.Uint64(b[56:64])),
		SumJit:     math.Float64frombits(binary.LittleEndian.Uint64(b[64:72])),
		PayloadLen: binary.LittleEndian.Uint32(b[72:76]),
		CRC32:      binary.LittleEndian.Uint32(b[76:80]),
	}, nil
}

func decodeChunkPayload(hdr ChunkHeader, payload []byte) ([]Sample, error) {
	if crc32.ChecksumIEEE(payload) != hdr.CRC32 {
		return nil, errBadCRC
	}
	r := flate.NewReader(bytes.NewReader(payload))
	raw, err := io.ReadAll(r)
	_ = r.Close()
	if err != nil {
		return nil, err
	}

	cnt := int(hdr.Count)
	out := make([]Sample, cnt)
	br := bytes.NewReader(raw)

	var prevTs, prevDelta int64
	for i := 0; i < cnt; i++ {
		v, err := binary.ReadVarint(br)
		if err != nil {
			return nil, errTruncated
		}
		switch i {
		case 0:
			prevTs = v
		case 1:
			prevDelta = v
			prevTs += prevDelta
		default:
			prevDelta += v
			prevTs += prevDelta
		}
		out[i].Ts = prevTs
	}

	readFloatCol := func(set func(*Sample, float64)) error {
		var prev uint64
		var b [8]byte
		for i := 0; i < cnt; i++ {
			if _, err := io.ReadFull(br, b[:]); err != nil {
				return errTruncated
			}
			cur := prev ^ binary.LittleEndian.Uint64(b[:])
			set(&out[i], math.Float64frombits(cur))
			prev = cur
		}
		return nil
	}
	if err := readFloatCol(func(s *Sample, v float64) { s.MaxDelay = v }); err != nil {
		return nil, err
	}
	if err := readFloatCol(func(s *Sample, v float64) { s.MinDelay = v }); err != nil {
		return nil, err
	}
	if err := readFloatCol(func(s *Sample, v float64) { s.AvgDelay = v }); err != nil {
		return nil, err
	}
	if err := readFloatCol(func(s *Sample, v float64) { s.LossPk = v }); err != nil {
		return nil, err
	}
	if err := readFloatCol(func(s *Sample, v float64) { s.Jitter = v }); err != nil {
		return nil, err
	}
	return out, nil
}
