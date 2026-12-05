import { useMemo, useState } from 'react';
import { Box } from '@mui/material';
import { keyframes } from '@mui/system';
import { fmtMs, nodeName } from '../api';
import { mono } from '../theme';

/* 声呐扫描 + 脉冲 + 血条浮现动画 */
const sweep = keyframes`from{transform:rotate(0deg)}to{transform:rotate(360deg)}`;
const pulse = keyframes`0%{r:5;opacity:.9}70%{r:17;opacity:0}100%{r:17;opacity:0}`;
const pulseFast = keyframes`0%{r:6;opacity:1}70%{r:22;opacity:0}100%{r:22;opacity:0}`;
const blink = keyframes`0%,100%{opacity:1}50%{opacity:.35}`;

const V = 400; // viewBox 边长
const C = V / 2; // 中心
const R = 182; // 最外环半径

// 严重度 → 血条颜色（0 正常 … 4 严重/离线）
const SEV_COLOR = ['#22d3ee', '#22d3ee', '#fbbf24', '#fb923c', '#f43f5e'];
// 严重度 → 落点半径（越严重越被拉向中心危险核心）
const SEV_RADIUS = [0.9, 0.9, 0.68, 0.5, 0.32];

const polar = (angle, r) => {
  const a = (angle - 90) * (Math.PI / 180);
  return [C + r * Math.cos(a), C + r * Math.sin(a)];
};

export default function HealthRadar({
  cfg, blips, arcs, stats, onPick, activeAddr, height = 360, dense = false,
}) {
  const [hover, setHover] = useState(null);

  const n = blips.length;
  const placed = useMemo(() => blips.map((b, i) => {
    const ang = n > 0 ? (i * 360) / n : 0;
    const rr = R * (SEV_RADIUS[b.sev] || 0.9);
    const [x, y] = polar(ang, rr);
    return { ...b, ang, x, y };
  }), [blips, n]);

  // 扫描光束经过时节点亮一下：用光束角度与节点角度的相位差驱动（纯 CSS，近似）
  const badCount = stats.bad + stats.offline;
  const allOk = badCount === 0;
  const coreOpacity = allOk ? 0.04 : Math.min(0.22, 0.06 + badCount * 0.03);

  const hv = hover != null ? placed[hover] : null;

  return (
    <Box sx={{
      position: 'relative', width: '100%', maxWidth: height * 1.08, mx: 'auto',
      aspectRatio: '1 / 1', userSelect: 'none',
    }}>
      <Box component="svg" viewBox={`0 0 ${V} ${V}`} sx={{ width: '100%', height: '100%', display: 'block' }}>
        <defs>
          <radialGradient id="radar-bg" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#111c3a" />
            <stop offset="60%" stopColor="#0b1428" />
            <stop offset="100%" stopColor="#070d1c" />
          </radialGradient>
          <radialGradient id="radar-core" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#f43f5e" stopOpacity="0.9" />
            <stop offset="100%" stopColor="#f43f5e" stopOpacity="0" />
          </radialGradient>
          <linearGradient id="radar-beam" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#34d399" stopOpacity="0.55" />
            <stop offset="100%" stopColor="#34d399" stopOpacity="0" />
          </linearGradient>
          <filter id="radar-glow" x="-60%" y="-60%" width="220%" height="220%">
            <feGaussianBlur stdDeviation="3.5" result="b" />
            <feMerge><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge>
          </filter>
        </defs>

        <circle cx={C} cy={C} r={R + 14} fill="url(#radar-bg)" />
        {/* 危险核心：异常越多越红 */}
        <circle cx={C} cy={C} r={R * 0.34} fill="url(#radar-core)" opacity={coreOpacity} />

        {/* 同心测距环 */}
        {[0.32, 0.5, 0.68, 0.9, 1].map((f) => (
          <circle key={f} cx={C} cy={C} r={R * f} fill="none" stroke="#38508a" strokeOpacity={f === 1 ? 0.5 : 0.2} strokeWidth={f === 1 ? 1.4 : 1} />
        ))}
        {/* 径向刻度 */}
        {Array.from({ length: 12 }).map((_, k) => {
          const [x, y] = polar(k * 30, R);
          return <line key={k} x1={C} y1={C} x2={x} y2={y} stroke="#38508a" strokeOpacity={0.14} strokeWidth={1} />;
        })}

        {/* 旋转扫描光束 */}
        <Box component="g" sx={{ transformOrigin: 'center', animation: `${sweep} 4.5s linear infinite` }}>
          <path d={`M ${C} ${C} L ${polar(0, R)[0]} ${polar(0, R)[1]} A ${R} ${R} 0 0 0 ${polar(-54, R)[0]} ${polar(-54, R)[1]} Z`}
            fill="url(#radar-beam)" filter="url(#radar-glow)" opacity={allOk ? 0.85 : 0.6} />
          <line x1={C} y1={C} x2={C} y2={C - R} stroke={allOk ? '#5eead4' : '#fca5a5'} strokeWidth={1.6} strokeOpacity={0.8} filter="url(#radar-glow)" />
        </Box>

        {/* 异常链路弧线（跨核心的红色脉络），数量过多时省略避免糊成一团 */}
        {arcs.length <= 44 && arcs.map((a, j) => {
          const p = placed[a.from]; const q = placed[a.to];
          if (!p || !q) return null;
          const mx = (p.x + q.x) / 2; const my = (p.y + q.y) / 2;
          // 向中心轻微内凹，形成雷达脉络感
          const cx = mx + (C - mx) * 0.35; const cy = my + (C - my) * 0.35;
          return (
            <path key={j} d={`M ${p.x} ${p.y} Q ${cx} ${cy} ${q.x} ${q.y}`} fill="none"
              stroke={a.sev >= 4 ? '#f43f5e' : '#fb923c'} strokeWidth={a.sev >= 4 ? 1.4 : 1} strokeOpacity={0.4} />
          );
        })}

        {/* 节点血条 */}
        {placed.map((b, i) => {
          const color = b.offline ? '#f43f5e' : SEV_COLOR[b.sev];
          const danger = b.sev >= 3 || b.offline;
          const active = activeAddr && b.addr === activeAddr;
          const isHover = hover === i;
          return (
            <g key={b.addr} transform={`translate(${b.x} ${b.y})`} style={{ cursor: 'pointer' }}
              onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover((h) => (h === i ? null : h))}
              onClick={() => onPick && onPick(b.addr)}>
              {danger && (
                <Box component="circle" r={6} fill="none" stroke={color} strokeWidth={1.5}
                  sx={{ animation: `${b.offline || b.sev >= 4 ? pulseFast : pulse} 1.8s ease-out infinite` }} />
              )}
              {(active || isHover) && <circle r={13} fill="none" stroke="#fff" strokeOpacity={0.5} strokeWidth={1} />}
              {b.offline ? (
                <>
                  <Box component="circle" r={5.5} fill="#1e0b12" stroke={color} strokeWidth={2}
                    sx={{ animation: `${blink} 1.4s ease-in-out infinite` }} />
                  <path d="M -2.4 -2.4 L 2.4 2.4 M 2.4 -2.4 L -2.4 2.4" stroke={color} strokeWidth={1.4} strokeLinecap="round" />
                </>
              ) : (
                <circle r={danger ? 5.5 : 4} fill={color} stroke="#0b1428" strokeWidth={1}
                  style={{ filter: danger ? `drop-shadow(0 0 5px ${color})` : 'none' }} />
              )}
              {(danger || isHover || active) && (
                <text x={0} y={-11} textAnchor="middle" fontSize={10.5}
                  fill={danger ? '#fecaca' : '#cbd5e1'} fontWeight={danger ? 700 : 500}
                  style={{ paintOrder: 'stroke', stroke: '#070d1c', strokeWidth: 3, strokeLinejoin: 'round' }}>
                  {b.name.length > 12 ? b.name.slice(0, 11) + '…' : b.name}
                </text>
              )}
            </g>
          );
        })}
      </Box>

      {/* 中心态势读数 */}
      <Box sx={{
        position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%,-50%)',
        textAlign: 'center', pointerEvents: 'none', width: '46%',
      }}>
        <Box sx={{ fontSize: dense ? 26 : 34, fontWeight: 800, lineHeight: 1, fontVariantNumeric: 'tabular-nums', color: allOk ? '#5eead4' : '#fb7185', letterSpacing: '-.02em', textShadow: '0 0 18px rgba(0,0,0,.6)' }}>
          {allOk ? 'OK' : badCount}
        </Box>
        <Box sx={{ fontSize: 10.5, color: '#93a3c4', mt: 0.5, letterSpacing: '.04em' }}>
          {allOk ? `${stats.links} 链路全部健康` : `${badCount} 处异常 / ${stats.links} 链路`}
        </Box>
        {stats.offline > 0 && (
          <Box sx={{ fontSize: 10, color: '#fca5a5', mt: 0.25, fontWeight: 700 }}>{stats.offline} 探针离线</Box>
        )}
      </Box>

      {/* 悬浮信息条 */}
      {hv && (
        <Box sx={{
          position: 'absolute', left: '50%', bottom: 6, transform: 'translateX(-50%)',
          bgcolor: 'rgba(7,13,28,.92)', color: '#e2e8f0', px: 1.5, py: 0.75, borderRadius: 2,
          border: '1px solid rgba(99,102,241,.4)', fontSize: 11.5, whiteSpace: 'nowrap', pointerEvents: 'none',
          boxShadow: '0 8px 24px rgba(0,0,0,.5)',
        }}>
          <b>{nodeName(cfg, hv.addr)}</b>
          <Box component="span" sx={{ fontFamily: mono, color: '#93a3c4', ml: 1 }}>{hv.addr}</Box>
          <Box sx={{ mt: 0.25, color: hv.offline ? '#fca5a5' : '#cbd5e1' }}>
            {hv.offline
              ? '探针离线 · 不可达'
              : (hv.badOut + hv.badIn > 0
                ? `出向异常 ${hv.badOut}/${hv.outOf} · 入向异常 ${hv.badIn}/${hv.inOf}` + (hv.worstDelay ? ` · 峰值 ${fmtMs(hv.worstDelay)}ms` : '')
                : `出向 ${hv.outOf} · 入向 ${hv.inOf} 链路全部正常`)}
          </Box>
        </Box>
      )}
    </Box>
  );
}
