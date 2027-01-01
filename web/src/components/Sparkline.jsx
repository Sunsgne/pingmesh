import { useMemo } from 'react';
import { sanitizeSeries } from '../api';
import { cn } from '../lib/utils';

const N = 90;
const W = 300;
const H = 30;

// 降到 N 桶: 延迟取均值, 丢包取峰值(取均值会把短时丢包抹平)
function bucket(data) {
  const d = sanitizeSeries(data && data.avgdelay);
  const l = sanitizeSeries(data && data.losspk);
  const len = Math.max(d.length, l.length);
  if (!len) return null;
  const n = Math.min(N, len);
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = Math.floor((i * len) / n);
    const b = Math.max(a + 1, Math.floor(((i + 1) * len) / n));
    let sum = 0; let cnt = 0; let loss = 0;
    for (let k = a; k < b; k++) {
      if (d[k] != null && !(l[k] >= 100)) { sum += d[k]; cnt++; }
      if (l[k] > loss) loss = l[k];
    }
    out.push({ v: cnt ? sum / cnt : null, loss });
  }
  return out;
}

export function Sparkline({ data, failed, area = false, className }) {
  const g = useMemo(() => {
    const pts = bucket(data);
    if (!pts) return null;
    const vals = pts.map((p) => p.v).filter((v) => v != null);
    const mean = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
    let lo = vals.length ? Math.min(...vals) : 0;
    let hi = vals.length ? Math.max(...vals) : 1;
    // 纵轴至少覆盖均值的 20%, 避免把零点几毫秒的正常抖动放大成剧烈波动
    const span = Math.max(hi - lo, mean * 0.2, 1);
    const mid = (hi + lo) / 2;
    lo = mid - span / 2; hi = mid + span / 2;
    const x = (i) => (pts.length > 1 ? (i * W) / (pts.length - 1) : W / 2);
    const y = (v) => 3 + (1 - (v - lo) / (hi - lo)) * (H - 10);
    const segs = [];
    let cur = [];
    pts.forEach((p, i) => {
      if (p.v == null) { if (cur.length) segs.push(cur); cur = []; } else cur.push([x(i), y(p.v)]);
    });
    if (cur.length) segs.push(cur);
    const str = (s) => s.map(([a, b], i) => `${i ? 'L' : 'M'}${a.toFixed(1)} ${b.toFixed(1)}`).join('');
    return {
      line: segs.map(str).join(''),
      fill: segs.filter((s) => s.length > 1).map((s) => `${str(s)}L${s[s.length - 1][0].toFixed(1)} ${H}L${s[0][0].toFixed(1)} ${H}Z`).join(''),
      bars: pts.map((p, i) => ({ x: x(i), h: p.loss > 0 ? 2 + (Math.min(p.loss, 100) / 100) ** 0.5 * (H - 6) : 0 })).filter((b) => b.h > 0),
    };
  }, [data]);

  if (failed) return <div className={cn('flex h-[30px] items-center text-xs text-muted', className)}>曲线获取失败</div>;
  if (!data) return <div className={cn('h-[30px] animate-pulse rounded bg-accent', className)} />;
  if (!g) return <div className={cn('flex h-[30px] items-center text-xs text-muted', className)}>无数据</div>;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true" className={cn('block h-[30px] w-full', className)}>
      {area && <path d={g.fill} className="fill-primary-soft" />}
      {g.bars.map((b) => <rect key={b.x} x={Math.min(b.x - 1.2, W - 2.4)} y={H - b.h} width="2.4" height={b.h} className="fill-danger" />)}
      <path d={g.line} fill="none" className="stroke-primary" strokeWidth="1.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
