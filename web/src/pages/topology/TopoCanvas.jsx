import { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Typography } from '@mui/material';
import { Maximize2, Minimize2, Minus, Plus, RotateCcw } from 'lucide-react';
import { asnCached, asnLookup, asnShort } from '../../api';
import { Button } from '../../components/shadcn/button';
import { regionOf, sortByRegion } from '../../lib/regions';
import { cityOf } from '../../lib/utils';
import { mono, palette } from '../../theme';
import { groupOf } from './graph';

// 视图坐标系: 宽屏贴近画布比例; 窄屏收窄画布并放大字号, 缩放后标签仍可读
const WIDE = { W: 1180, H: 820, R: 285, font: 12.5, sub: 11.5, gap: 18 };
const NARROW = { W: 640, H: 700, R: 190, font: 15, sub: 13, gap: 16 };

function fmtDelay(ms) {
  if (ms == null || !(ms > 0)) return '-';
  return ms < 10 ? `${ms.toFixed(1)} ms` : `${Math.round(ms)} ms`;
}

// 两点间的弧线: 控制点拉向圆心, 同一节点出发的线先聚拢再散开
function chordPath(u, v, C) {
  const mx = (u.x + v.x) / 2;
  const my = (u.y + v.y) / 2;
  let cx = mx + (C.x - mx) * 0.74;
  let cy = my + (C.y - my) * 0.74;
  const dx = v.x - u.x;
  const dy = v.y - u.y;
  const len = Math.hypot(dx, dy) || 1;
  // 接近直径的连线给一点法向偏移, 避免全部叠在圆心同一条直线上
  if (Math.hypot(mx - C.x, my - C.y) < C.r * 0.2) { cx += (-dy / len) * 34; cy += (dx / len) * 34; }
  return `M ${u.x.toFixed(1)} ${u.y.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${v.x.toFixed(1)} ${v.y.toFixed(1)}`;
}

export default function TopoCanvas({
  model, st, state, metrics, focusAddr, narrow, isFs, onToggleFs, onSelectNode, onClickEdge, onDrillGroup, controls,
}) {
  const wrapRef = useRef(null);
  const [hoverNode, setHoverNode] = useState('');
  const [hoverEdge, setHoverEdge] = useState(null);
  const [mousePos, setMousePos] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragStart = useRef(null);
  const [, setAsnTick] = useState(0);

  // 构建布局: 区分普通节点拓扑与分组聚合视图
  const V = narrow ? NARROW : WIDE;
  const layout = useMemo(() => {
    const C = { x: V.W / 2, y: V.H / 2, r: V.R };
    const isGroupView = state.view === 'group' && model.groupNames.length >= 2;
    if (isGroupView) {
      const gs = {};
      Object.values(model.nodes).forEach((n) => {
        const g = groupOf(n);
        const e = gs[g] || (gs[g] = { id: g, name: g, count: 0, probes: 0, badNodes: 0 });
        e.count++;
        if (n.source) e.probes++;
        if (st.nodeBad[n.addr]) e.badNodes++;
      });
      const ge = {};
      Object.keys(model.links).forEach((k) => {
        const l = model.links[k];
        const gf = groupOf(model.nodes[l.from]);
        const gt = groupOf(model.nodes[l.to]);
        const key = gf === gt ? `${gf}|${gf}` : (gf < gt ? `${gf}|${gt}` : `${gt}|${gf}`);
        const e = ge[key] || (ge[key] = { a: gf < gt ? gf : gt, b: gf < gt ? gt : gf, total: 0, bad: 0, inner: gf === gt });
        e.total++;
        if (st.linkSt[k] && st.linkSt[k].bad) e.bad++;
      });
      let gList = model.groupNames.map((g) => gs[g]).filter(Boolean);
      const rawEdges = Object.values(ge).filter((e) => !e.inner && (!state.badOnly || e.bad > 0));
      if (state.badOnly) {
        const keep = new Set();
        gList.forEach((g) => { if (g.badNodes > 0 || (ge[`${g.id}|${g.id}`] && ge[`${g.id}|${g.id}`].bad > 0)) keep.add(g.id); });
        rawEdges.forEach((e) => { keep.add(e.a); keep.add(e.b); });
        gList = gList.filter((g) => keep.has(g.id));
      }
      const nCount = gList.length;
      const r = nCount <= 6 ? V.R * 0.8 : V.R;
      const nodeMap = {};
      const placed = gList.map((g, i) => {
        const angle = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(nCount, 1);
        const inner = ge[`${g.id}|${g.id}`];
        const bad = g.badNodes > 0 || (inner && inner.bad > 0);
        const item = {
          id: g.id, name: `${g.name} (${g.count})`, rawName: g.name, addr: '',
          isGroup: true, count: g.count, probes: g.probes, badNodes: g.badNodes,
          innerTotal: inner ? inner.total : 0, innerBad: inner ? inner.bad : 0,
          bad, pending: false, ctx: false, region: { id: 'grp', label: '分组', color: '#0b84c6' },
          angle, x: C.x + r * Math.cos(angle), y: C.y + r * Math.sin(angle),
        };
        nodeMap[g.id] = item;
        return item;
      });
      const edges = rawEdges
        .filter((e) => nodeMap[e.a] && nodeMap[e.b])
        .map((e) => {
          const u = nodeMap[e.a];
          const v = nodeMap[e.b];
          return {
            key: `${e.a}|${e.b}`, a: e.a, b: e.b, aName: u.rawName, bName: v.rawName,
            bad: e.bad > 0, pending: false, isGroup: true, total: e.total, badCount: e.bad,
            d: chordPath(u, v, C),
          };
        });
      return { isGroupView: true, nodes: placed, nodeMap, edges, badEdges: edges.filter((e) => e.bad).length };
    }

    // 节点视图: 先筛选可见节点
    const { nodes, links } = model;
    const match = {};
    Object.keys(nodes).forEach((addr) => {
      const n = nodes[addr];
      if (state.group && groupOf(n) !== state.group) return;
      if (state.qAddr && n.addr !== state.qAddr) return;
      match[addr] = true;
    });
    let vis = {};
    Object.keys(match).forEach((a) => { vis[a] = 1; });
    if (state.group || state.qAddr) {
      Object.values(links).forEach((l) => {
        if (match[l.from] && !match[l.to] && !vis[l.to]) vis[l.to] = 2;
        if (match[l.to] && !match[l.from] && !vis[l.from]) vis[l.from] = 2;
      });
    }
    if (state.badOnly) {
      const keep = {};
      Object.keys(links).forEach((k) => {
        const l = links[k];
        if (st.linkSt[k] && st.linkSt[k].bad && vis[l.from] && vis[l.to]) {
          keep[l.from] = vis[l.from];
          keep[l.to] = vis[l.to];
        }
      });
      Object.keys(nodes).forEach((addr) => { if (st.nodeBad[addr] && vis[addr]) keep[addr] = vis[addr]; });
      vis = keep;
    }

    // 同区域机房相邻; 起点转到左下, 中国大陆落在上方
    const visList = sortByRegion(Object.keys(vis).map((addr) => ({ ...nodes[addr], ctx: vis[addr] === 2, region: regionOf(nodes[addr].name) })), (n) => n.name);
    const nCount = visList.length;
    const r = nCount <= 6 ? V.R * 0.8 : V.R;
    const turn = Math.round((nCount * 8) / 18);
    const nodeMap = {};
    const placed = visList.map((n, i) => {
      const angle = -Math.PI / 2 + (2 * Math.PI * (i - turn)) / Math.max(nCount, 1);
      const item = {
        id: n.addr, addr: n.addr, name: n.name, group: n.group, source: n.source, missing: n.missing,
        ctx: n.ctx, region: n.region, bad: !!st.nodeBad[n.addr],
        angle, x: C.x + r * Math.cos(angle), y: C.y + r * Math.sin(angle),
        badLinkCnt: 0,
      };
      nodeMap[n.addr] = item;
      return item;
    });

    // 合并双向链路 (A→B, B→A) 为单条丝滑弦弧, 彻底消灭 306 条重叠箭头毛线球
    const pairMap = {};
    Object.keys(links).forEach((k) => {
      const l = links[k];
      if (!nodeMap[l.from] || !nodeMap[l.to]) return;
      const lst = st.linkSt[k] || { bad: false, pending: true };
      if (state.badOnly && !lst.bad) return;
      const m = metrics && metrics[l.from] && metrics[l.from][l.to];
      const lo = l.from < l.to ? l.from : l.to;
      const hi = l.from < l.to ? l.to : l.from;
      const pk = `${lo}|${hi}`;
      let e = pairMap[pk];
      if (!e) {
        const u = nodeMap[lo];
        const v = nodeMap[hi];
        e = pairMap[pk] = {
          key: pk, a: lo, b: hi, aName: u.name, bName: v.name,
          ab: null, ba: null, bad: false, pending: true,
          d: chordPath(u, v, C),
        };
      }
      const dirInfo = { bad: lst.bad, pending: lst.pending, delay: m ? m.d : null, loss: m ? m.l : null, jitter: m ? m.j : null };
      if (l.from === lo) e.ab = dirInfo;
      else e.ba = dirInfo;
      if (lst.bad) {
        e.bad = true;
        nodeMap[l.from].badLinkCnt++;
        nodeMap[l.to].badLinkCnt++;
      }
      if (!lst.pending) e.pending = false;
    });

    const edges = Object.values(pairMap).map((e) => {
      const ds = [e.ab && e.ab.delay, e.ba && e.ba.delay].filter((v) => v != null && v > 0);
      e.avgDelay = ds.length ? ds.reduce((a, b) => a + b, 0) / ds.length : null;
      return e;
    });
    // 健康边先画、告警边后画, 保证红线始终在最顶层
    edges.sort((x, y) => (x.bad ? 1 : 0) - (y.bad ? 1 : 0));

    return { isGroupView: false, nodes: placed, nodeMap, edges, badEdges: edges.filter((e) => e.bad).length };
  }, [model, st, state, metrics, V]);

  // 悬停优先, 其次是选中的节点
  const activeId = hoverNode || (!layout.isGroupView && layout.nodeMap[focusAddr] ? focusAddr : '');

  // 聚焦节点时统计与各对端的直连延迟, 用于在每个对端旁展示实时 RTT 微标签
  const peerInfo = useMemo(() => {
    if (!activeId || layout.isGroupView) return null;
    const map = {};
    layout.edges.forEach((e) => {
      if (e.a !== activeId && e.b !== activeId) return;
      const other = e.a === activeId ? e.b : e.a;
      const outDir = e.a === activeId ? e.ab : e.ba;
      const inDir = e.a === activeId ? e.ba : e.ab;
      const ms = (outDir && outDir.delay > 0) ? outDir.delay : ((inDir && inDir.delay > 0) ? inDir.delay : e.avgDelay);
      map[other] = { ms, bad: e.bad, loss: outDir ? outDir.loss : null };
    });
    return map;
  }, [activeId, layout]);

  const onWheel = (e) => {
    if (!e.ctrlKey && !e.metaKey && Math.abs(e.deltaY) < 4) return;
    e.preventDefault();
    const factor = e.deltaY > 0 ? 0.92 : 1.09;
    setZoom((z) => Math.max(0.65, Math.min(2.8, Number((z * factor).toFixed(3)))));
  };

  const onPointerDown = (e) => {
    if (e.target.closest('[data-topo-interactive="1"]')) return;
    setDragging(true);
    dragStart.current = { x: e.clientX - pan.x, y: e.clientY - pan.y };
  };
  const onPointerMove = (e) => {
    if (wrapRef.current) {
      const rect = wrapRef.current.getBoundingClientRect();
      setMousePos({ x: e.clientX - rect.left, y: e.clientY - rect.top });
    }
    if (dragging && dragStart.current) {
      setPan({ x: e.clientX - dragStart.current.x, y: e.clientY - dragStart.current.y });
    }
  };
  const onPointerUp = () => { setDragging(false); dragStart.current = null; };

  const resetView = () => { setZoom(1); setPan({ x: 0, y: 0 }); };

  const handleEdgeClick = (e) => {
    if (e.isGroup || !onClickEdge) return;
    // 若某方向告警优先诊断告警方向, 否则优先按聚焦节点方向
    let from = e.a; let to = e.b; let fromName = e.aName; let toName = e.bName;
    const abBad = !!(e.ab && e.ab.bad);
    const baBad = !!(e.ba && e.ba.bad);
    if (baBad && !abBad) {
      from = e.b; to = e.a; fromName = e.bName; toName = e.aName;
    } else if (activeId === e.b && e.ba && abBad === baBad) {
      from = e.b; to = e.a; fromName = e.bName; toName = e.aName;
    }
    onClickEdge({ from, to, fromName, toName });
  };

  const handleNodeClick = (n) => {
    if (n.isGroup) {
      if (onDrillGroup) onDrillGroup(n.rawName);
      return;
    }
    if (onSelectNode) onSelectNode(n.addr);
  };

  const activeRegions = useMemo(() => {
    const seen = new Set();
    const list = [];
    layout.nodes.forEach((n) => {
      if (!n.region || seen.has(n.region.id)) return;
      seen.add(n.region.id);
      list.push(n.region);
    });
    return list;
  }, [layout.nodes]);

  const overviewOpacity = layout.edges.length > 100 ? 0.16 : 0.34;
  const mouseBox = wrapRef.current ? [wrapRef.current.clientWidth, wrapRef.current.clientHeight] : [800, 600];
  return (
    <Box
      ref={wrapRef}
      onWheel={onWheel}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerLeave={() => { onPointerUp(); setHoverNode(''); setHoverEdge(null); }}
      sx={{
        position: 'relative', width: '100%', height: '100%', overflow: 'hidden',
        cursor: dragging ? 'grabbing' : 'grab', userSelect: 'none', touchAction: narrow ? 'pan-y' : 'none',
        backgroundImage: 'radial-gradient(rgba(20,24,31,.07) 1px, transparent 1px)', backgroundSize: '22px 22px',
        '@keyframes topoDash': { to: { strokeDashoffset: -24 } },
        '@media (prefers-reduced-motion: reduce)': { '& path': { animation: 'none !important' } },
      }}
    >
      <svg
        viewBox={`0 0 ${V.W} ${V.H}`}
        preserveAspectRatio="xMidYMid meet"
        style={{
          width: '100%', height: '100%', display: 'block',
          transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
          transformOrigin: 'center center',
          transition: dragging ? 'none' : 'transform 160ms ease-out',
        }}
      >
        {/* 专线弦弧层 */}
        <g>
          {layout.edges.map((e) => {
            const isHoveredEdge = hoverEdge && hoverEdge.key === e.key;
            const isIncident = activeId && (e.a === activeId || e.b === activeId);
            const other = activeId && layout.nodeMap[e.a === activeId ? e.b : e.a];
            const color = e.bad ? palette.red : isIncident ? other.region.color : isHoveredEdge ? palette.text2 : '#8b94a1';
            const width = isHoveredEdge ? 2.4 : (isIncident || e.bad ? 1.7 : 1);
            const opacity = isHoveredEdge || e.bad ? 1 : isIncident ? 0.9 : (activeId ? 0.1 : overviewOpacity);

            return (
              <g key={e.key}>
                <path
                  d={e.d}
                  fill="none"
                  stroke={color}
                  strokeWidth={width}
                  strokeOpacity={opacity}
                  strokeDasharray={e.bad ? '6 4' : undefined}
                  style={{
                    transition: 'stroke-opacity 180ms ease, stroke-width 180ms ease',
                    animation: e.bad ? 'topoDash 1.2s linear infinite' : undefined,
                    pointerEvents: 'none',
                  }}
                />
                {/* 加宽透明命中热区, 便于精准悬停和点击进入诊断 */}
                <path
                  d={e.d}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={isIncident || e.bad ? 12 : 6}
                  data-topo-interactive="1"
                  style={{ cursor: e.isGroup ? 'default' : 'pointer' }}
                  onMouseEnter={() => setHoverEdge(e)}
                  onMouseLeave={() => setHoverEdge((cur) => (cur && cur.key === e.key ? null : cur))}
                  onClick={() => handleEdgeClick(e)}
                />
              </g>
            );
          })}
        </g>

        <g>
          {layout.nodes.map((n) => {
            const isSelf = activeId === n.id;
            const peer = peerInfo && peerInfo[n.id];
            const color = n.bad ? palette.red : n.region.color;
            const rNode = n.isGroup ? 14 : (isSelf ? 10 : 6.5);
            const cos = Math.cos(n.angle);
            const sin = Math.sin(n.angle);
            // 标签沿半径向外放, 上下两端居中, 不压住连线
            const mid = Math.abs(cos) < 0.2;
            const dist = rNode + V.gap - 6;
            const lx = n.x + dist * cos;
            const line = V.sub + 4;
            const ly = mid ? (sin < 0 ? n.y - rNode - 8 - line : n.y + rNode + V.font + 6) : n.y + dist * sin + (sin < -0.5 ? -4 : 2);
            const anchor = mid ? 'middle' : (cos > 0 ? 'start' : 'end');
            const city = n.isGroup ? '' : cityOf(n.name);
            const note = n.bad ? '无法访问' : isSelf && !hoverNode ? '已选中' : peer ? `${fmtDelay(peer.ms)}${peer.bad ? ' · 异常' : ''}` : '';
            return (
              <g key={n.id} data-topo-interactive="1" role="button" tabIndex={0} aria-label={n.name}
                style={{ cursor: 'pointer', outline: 'none', opacity: activeId && !isSelf && !peer ? 0.35 : (n.ctx ? 0.75 : 1), transition: 'opacity 180ms ease' }}
                onMouseEnter={() => {
                  setHoverNode(n.id);
                  if (n.addr) asnLookup(n.addr).then(() => setAsnTick((t) => t + 1)).catch(() => {});
                }}
                onMouseLeave={() => setHoverNode((cur) => (cur === n.id ? '' : cur))}
                onFocus={() => setHoverNode(n.id)} onBlur={() => setHoverNode('')}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleNodeClick(n); } }}
                onClick={() => handleNodeClick(n)}>
                <circle cx={n.x} cy={n.y} r={rNode + 9} fill="transparent" />
                <circle cx={n.x} cy={n.y} r={rNode} fill="#fff" stroke={color} strokeWidth={isSelf ? 3.5 : 2.6} />
                <text x={lx} y={ly} textAnchor={anchor} fill={palette.text} fontSize={V.font} fontWeight="650" fontFamily={mono}>{n.name}</text>
                {(city || note) && (
                  <text x={lx} y={ly + line} textAnchor={anchor} fill={n.bad || (peer && peer.bad) ? palette.red : palette.text3} fontSize={V.sub} style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {[city, note].filter(Boolean).join(' · ')}
                  </text>
                )}
              </g>
            );
          })}
        </g>
      </svg>

      {layout.nodes.length === 0 && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center text-[13px] text-secondary">
          {state.badOnly ? '当前时间范围内没有异常节点或线路' : '没有匹配的节点'}
        </div>
      )}

      {activeRegions.length > 0 && (
        <div className="pointer-events-none absolute bottom-4 left-4 flex max-w-[calc(100%-220px)] flex-wrap gap-x-4 gap-y-1 rounded-[9px] border border-border bg-card px-3 py-2 text-xs shadow-card max-[900px]:bottom-2 max-[900px]:left-2">
          {activeRegions.map((r) => <span key={r.id} className="inline-flex items-center gap-1.5"><span className="size-[7px] rounded-full" style={{ background: r.color }} />{r.label}</span>)}
        </div>
      )}

      <div data-topo-interactive="1" className="absolute bottom-4 right-4 flex items-center gap-1 rounded-[9px] border border-border bg-card p-1 shadow-card max-[900px]:bottom-2 max-[900px]:right-2">
        {controls}
        <Button variant="ghost" size="icon" className="size-7" aria-label="放大" title="放大" onClick={() => setZoom((z) => Math.min(2.8, z * 1.18))}><Plus /></Button>
        <Button variant="ghost" size="icon" className="size-7" aria-label="缩小" title="缩小" onClick={() => setZoom((z) => Math.max(0.65, z * 0.85))}><Minus /></Button>
        <Button variant="ghost" size="icon" className="size-7" aria-label="重置视图" title="重置视图" onClick={resetView}><RotateCcw /></Button>
        <Button variant="ghost" size="icon" className="size-7" aria-label={isFs ? '退出全屏' : '全屏'} title={isFs ? '退出全屏' : '全屏'} onClick={onToggleFs}>{isFs ? <Minimize2 /> : <Maximize2 />}</Button>
      </div>

      {/* 悬浮提示卡(节点 / 双向链路) */}
      {(hoverEdge || (hoverNode && layout.nodeMap[hoverNode])) && (
        <Box
          sx={{
            position: 'absolute',
            left: Math.min(Math.max(mousePos.x + 14, 12), mouseBox[0] - 250),
            top: Math.min(Math.max(mousePos.y + 14, 52), mouseBox[1] - 130),
            pointerEvents: 'none', zIndex: 20, minWidth: 200, maxWidth: 260,
            px: 1.5, py: 1.1, borderRadius: '10px',
            bgcolor: '#fff', color: '#14181f',
            border: '1px solid #e6e8eb', boxShadow: '0 10px 30px rgba(20,24,31,.14)',
          }}
        >
          {hoverEdge ? (
            hoverEdge.isGroup ? (
              <>
                <Typography sx={{ fontSize: 12.5, fontWeight: 700, mb: 0.5 }}>{hoverEdge.aName} ↔ {hoverEdge.bName}</Typography>
                <Typography sx={{ fontSize: 11.5, color: '#566070' }}>
                  跨组链路 {hoverEdge.total} 条 · {hoverEdge.badCount > 0 ? <b style={{ color: '#d1293d' }}>异常 {hoverEdge.badCount} 条</b> : <span style={{ color: '#00702f' }}>全部正常</span>}
                </Typography>
              </>
            ) : (
              <>
                <Typography sx={{ fontSize: 12.5, fontWeight: 700, mb: 0.6 }}>{hoverEdge.aName} ↔ {hoverEdge.bName}</Typography>
                {hoverEdge.ab && (
                  <Typography sx={{ fontSize: 11.5, fontFamily: mono, color: hoverEdge.ab.bad ? '#d1293d' : '#566070', lineHeight: 1.6 }}>
                    → {fmtDelay(hoverEdge.ab.delay)} · 丢包 {hoverEdge.ab.loss != null ? `${hoverEdge.ab.loss.toFixed(1)}%` : '-'}
                  </Typography>
                )}
                {hoverEdge.ba && (
                  <Typography sx={{ fontSize: 11.5, fontFamily: mono, color: hoverEdge.ba.bad ? '#d1293d' : '#566070', lineHeight: 1.6 }}>
                    ← {fmtDelay(hoverEdge.ba.delay)} · 丢包 {hoverEdge.ba.loss != null ? `${hoverEdge.ba.loss.toFixed(1)}%` : '-'}
                  </Typography>
                )}
                <Typography sx={{ fontSize: 10.5, color: '#7d8795', mt: 0.6 }}>点击连线查看完整告警诊断</Typography>
              </>
            )
          ) : (() => {
            const n = layout.nodeMap[hoverNode];
            const asn = n.addr ? asnCached(n.addr) : null;
            return (
              <>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: 0.4 }}>
                  <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: n.bad ? '#d1293d' : n.region.color }} />
                  <Typography sx={{ fontSize: 13, fontWeight: 700 }}>{n.name}</Typography>
                </Box>
                {n.isGroup ? (
                  <Typography sx={{ fontSize: 11.5, color: '#566070' }}>
                    成员 {n.count} 个（探测 {n.probes}）· 点击下钻
                  </Typography>
                ) : (
                  <>
                    <Typography sx={{ fontSize: 11.5, fontFamily: mono, color: '#566070' }}>{n.addr}</Typography>
                    <Typography sx={{ fontSize: 11.5, color: n.bad ? '#d1293d' : '#00702f', mt: 0.25 }}>
                      {n.bad ? '节点不可达' : `${n.region.label} · ${n.source ? '探测节点' : '被测目标'}`}
                    </Typography>
                    {asn && <Typography sx={{ fontSize: 11, color: '#566070', mt: 0.25 }}>{asnShort(asn)}</Typography>}
                    <Typography sx={{ fontSize: 10.5, color: '#7d8795', mt: 0.5 }}>点击锁定聚焦该节点直连专线</Typography>
                  </>
                )}
              </>
            );
          })()}
        </Box>
      )}
    </Box>
  );
}
