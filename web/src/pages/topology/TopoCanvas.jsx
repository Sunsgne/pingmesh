import { useEffect, useMemo, useRef, useState } from 'react';
import { Box, IconButton, Tooltip, Typography } from '@mui/material';
import AddIcon from '@mui/icons-material/Add';
import RemoveIcon from '@mui/icons-material/Remove';
import RestartAltIcon from '@mui/icons-material/RestartAlt';
import DarkModeOutlinedIcon from '@mui/icons-material/DarkModeOutlined';
import LightModeOutlinedIcon from '@mui/icons-material/LightModeOutlined';
import FullscreenIcon from '@mui/icons-material/Fullscreen';
import FullscreenExitIcon from '@mui/icons-material/FullscreenExit';
import { asnCached, asnLookup, asnShort, loadPref, savePref } from '../../api';
import { mono } from '../../theme';
import { groupOf } from './graph';

// 视图坐标系(980×680 紧凑宽屏比例, 圆环饱满占满画布, 四周预留充足外向标签空间, 绝不裁切、绝不与连线重叠)
const VB_W = 980;
const VB_H = 680;
const CX = VB_W / 2;
const CY = VB_H / 2 + 4;
const RING_R = 228;

// 按节点名称 IATA/城市前缀自动归类区域(未显式分组时也能自然聚类成地理扇区)
const REGIONS = [
  { id: 'cn', label: '中国大陆', light: '#0284c7', dark: '#38bdf8', re: /^(PEK|PVG|SHA|CAN|SZX|CTU|HGH|NKG|WUH|XIY|BJS|CSX|DLC|TSN)/i },
  { id: 'hktw', label: '港澳台', light: '#6366f1', dark: '#a78bfa', re: /^(HKG|TPE|MFM|KHH)/i },
  { id: 'sea', label: '东南亚', light: '#059669', dark: '#34d399', re: /^(SIN|SGP|KUL|BKK|SGN|CGK|MNL|HAN)/i },
  { id: 'nea', label: '日韩', light: '#db2777', dark: '#f472b6', re: /^(TYO|NRT|HND|OSA|KIX|SEL|ICN|PUS)/i },
  { id: 'global', label: '欧美海外', light: '#d97706', dark: '#fbbf24', re: /^(LAX|SJC|SEA|NYC|EWR|IAD|DFW|ORD|MIA|FRA|LON|LHR|AMS|PAR|CDG|SYD|YYZ)/i },
];
const FALLBACK_REGION = { id: 'other', label: '其他节点', light: '#4f46e5', dark: '#818cf8' };

function regionOf(node, dark) {
  const name = (node && node.name) || '';
  for (let i = 0; i < REGIONS.length; i++) {
    if (REGIONS[i].re.test(name)) {
      const r = REGIONS[i];
      return { id: r.id, label: r.label, color: dark ? r.dark : r.light };
    }
  }
  return { id: FALLBACK_REGION.id, label: FALLBACK_REGION.label, color: dark ? FALLBACK_REGION.dark : FALLBACK_REGION.light };
}

// 延迟色阶(深浅画布分别校色, 浅色下采用高对比宝石色系确保白底清晰锐利)
function latencyColor(ms, bad, pending, dark) {
  if (bad) return dark ? '#fb7185' : '#e11d48';
  if (pending) return dark ? '#475569' : '#cbd5e1';
  if (ms == null || !(ms > 0)) return dark ? '#2dd4bf' : '#059669';
  if (ms < 30) return dark ? '#34d399' : '#059669';   // 同城/近距离 <30ms
  if (ms < 80) return dark ? '#38bdf8' : '#0284c7';   // 国内/亚洲短途 30-80ms
  if (ms < 150) return dark ? '#818cf8' : '#4f46e5';  // 亚洲长途/跨洋 80-150ms
  return dark ? '#fbbf24' : '#d97706';                // 跨洲远程 ≥150ms
}

function fmtDelay(ms) {
  if (ms == null || !(ms > 0)) return '-';
  return ms < 10 ? `${ms.toFixed(1)}ms` : `${Math.round(ms)}ms`;
}

// 计算圆环上两点之间的柔美内收二次贝塞尔弧(自动避让中心徽标并消除毛线球锐角)
function chordPath(x1, y1, x2, y2, a1, a2) {
  let diff = Math.abs(a1 - a2);
  if (diff > Math.PI) diff = 2 * Math.PI - diff;
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  // 张角越大, 控制点越靠近圆心但保留柔和张力; 180°对径边做轻微法向偏移, 避免所有对径边死锁在同一像素点
  const pull = 0.42 + 0.34 * (diff / Math.PI);
  let cx = mx + (CX - mx) * pull;
  let cy = my + (CY - my) * pull;
  if (diff > Math.PI * 0.88) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy) || 1;
    cx += (-dy / len) * 28;
    cy += (dx / len) * 28;
  }
  return `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
}

// 圆弧 SVG 路径(用于节点环上的区域扇区微弧)
function arcPath(r, startRad, endRad) {
  const x1 = CX + r * Math.cos(startRad);
  const y1 = CY + r * Math.sin(startRad);
  const x2 = CX + r * Math.cos(endRad);
  const y2 = CY + r * Math.sin(endRad);
  let delta = endRad - startRad;
  if (delta < 0) delta += 2 * Math.PI;
  const large = delta > Math.PI ? 1 : 0;
  return `M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`;
}

export default function TopoCanvas({
  model, st, state, metrics, onSelectNode, onClickEdge, onDrillGroup,
}) {
  const wrapRef = useRef(null);
  // 默认浅色画布与平台整体视觉统一; 保留右上角按钮随时切深色大屏模式
  const [dark, setDark] = useState(() => loadPref('sp-topo-theme', 'light') === 'dark');
  const [hoverNode, setHoverNode] = useState('');
  const [hoverEdge, setHoverEdge] = useState(null);
  const [mousePos, setMousePos] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [isFs, setIsFs] = useState(false);
  const dragStart = useRef(null);
  const [, setAsnTick] = useState(0);

  const toggleDark = () => setDark((d) => { savePref('sp-topo-theme', !d ? 'dark' : 'light'); return !d; });

  useEffect(() => {
    const onFs = () => setIsFs(document.fullscreenElement === wrapRef.current);
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const toggleFs = () => {
    if (!wrapRef.current) return;
    if (document.fullscreenElement === wrapRef.current) document.exitFullscreen().catch(() => {});
    else if (wrapRef.current.requestFullscreen) wrapRef.current.requestFullscreen().catch(() => {});
  };

  // 构建布局: 区分普通节点拓扑与分组聚合视图
  const layout = useMemo(() => {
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
      const r = nCount <= 6 ? 190 : RING_R;
      const nodeMap = {};
      const placed = gList.map((g, i) => {
        const angle = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(nCount, 1);
        const inner = ge[`${g.id}|${g.id}`];
        const bad = g.badNodes > 0 || (inner && inner.bad > 0);
        const item = {
          id: g.id, name: `${g.name} (${g.count})`, rawName: g.name, addr: '',
          isGroup: true, count: g.count, probes: g.probes, badNodes: g.badNodes,
          innerTotal: inner ? inner.total : 0, innerBad: inner ? inner.bad : 0,
          bad, pending: false, ctx: false, region: { id: 'grp', label: '分组', color: '#38bdf8' },
          angle, x: CX + r * Math.cos(angle), y: CY + r * Math.sin(angle),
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
            d: chordPath(u.x, u.y, v.x, v.y, u.angle, v.angle),
          };
        });
      return { isGroupView: true, nodes: placed, nodeMap, edges, regionArcs: [], badEdges: edges.filter((e) => e.bad).length, totalDirLinks: Object.keys(model.links).length, avgRtt: null };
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

    // 按地理区域有序排列节点, 让同区域机房自然相邻
    const regOrder = { cn: 0, hktw: 1, sea: 2, nea: 3, global: 4, other: 5 };
    const visList = Object.keys(vis)
      .map((addr) => ({ ...nodes[addr], ctx: vis[addr] === 2, region: regionOf(nodes[addr], dark) }))
      .sort((a, b) => {
        const ra = regOrder[a.region.id] ?? 9;
        const rb = regOrder[b.region.id] ?? 9;
        if (ra !== rb) return ra - rb;
        return a.name.localeCompare(b.name);
      });

    const nCount = visList.length;
    const r = nCount <= 6 ? 190 : RING_R;
    const nodeMap = {};
    const placed = visList.map((n, i) => {
      const angle = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(nCount, 1);
      const item = {
        id: n.addr, addr: n.addr, name: n.name, group: n.group, source: n.source, missing: n.missing,
        ctx: n.ctx, region: n.region, bad: !!st.nodeBad[n.addr],
        angle, x: CX + r * Math.cos(angle), y: CY + r * Math.sin(angle),
        badLinkCnt: 0,
      };
      nodeMap[n.addr] = item;
      return item;
    });

    // 合并双向链路 (A→B, B→A) 为单条丝滑弦弧, 彻底消灭 306 条重叠箭头毛线球
    const pairMap = {};
    let totalDirLinks = 0;
    let rttSum = 0;
    let rttN = 0;
    Object.keys(links).forEach((k) => {
      const l = links[k];
      if (!nodeMap[l.from] || !nodeMap[l.to]) return;
      const lst = st.linkSt[k] || { bad: false, pending: true };
      if (state.badOnly && !lst.bad) return;
      totalDirLinks++;
      const m = metrics && metrics[l.from] && metrics[l.from][l.to];
      if (m && m.d > 0) { rttSum += m.d; rttN++; }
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
          d: chordPath(u.x, u.y, v.x, v.y, u.angle, v.angle),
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

    // 计算同区域连续节点对应的外圈微弧
    const regionArcs = [];
    if (nCount >= 4) {
      const step = (2 * Math.PI) / nCount;
      let i = 0;
      while (i < nCount) {
        const reg = placed[i].region;
        let j = i;
        while (j + 1 < nCount && placed[j + 1].region.id === reg.id) j++;
        if (j > i) {
          regionArcs.push({
            id: `${reg.id}-${i}`,
            label: reg.label,
            color: reg.color,
            d: arcPath(r, placed[i].angle - step * 0.22, placed[j].angle + step * 0.22),
          });
        }
        i = j + 1;
      }
    }

    return {
      isGroupView: false,
      nodes: placed,
      nodeMap,
      edges,
      regionArcs,
      badEdges: edges.filter((e) => e.bad).length,
      totalDirLinks,
      avgRtt: rttN > 0 ? rttSum / rttN : null,
    };
  }, [model, st, state, metrics, dark]);

  // 聚焦节点 = 悬停优先, 其次是工具栏/右侧列表选中的 qAddr
  const activeId = hoverNode || (!layout.isGroupView ? state.qAddr : '');
  const activeNode = activeId ? layout.nodeMap[activeId] : null;

  // 聚焦节点时统计与各对端的直连延迟, 用于在每个对端旁展示实时 RTT 微标签
  const peerInfo = useMemo(() => {
    if (!activeId || layout.isGroupView) return null;
    const map = {};
    let sum = 0; let cnt = 0; let badCnt = 0;
    layout.edges.forEach((e) => {
      if (e.a !== activeId && e.b !== activeId) return;
      const other = e.a === activeId ? e.b : e.a;
      const outDir = e.a === activeId ? e.ab : e.ba;
      const inDir = e.a === activeId ? e.ba : e.ab;
      const ms = (outDir && outDir.delay > 0) ? outDir.delay : ((inDir && inDir.delay > 0) ? inDir.delay : e.avgDelay);
      map[other] = { ms, bad: e.bad, loss: outDir ? outDir.loss : null };
      if (ms != null && ms > 0) { sum += ms; cnt++; }
      if (e.bad) badCnt++;
    });
    return { map, links: Object.keys(map).length, avg: cnt ? sum / cnt : null, badCnt };
  }, [activeId, layout]);

  // 画布配色(默认浅色平台同源画布: 与 #f1f5f9 / #ffffff / #4f46e5 完美融合; 可选深色大屏模式)
  const T = dark ? {
    bg: 'radial-gradient(ellipse 85% 80% at 50% 48%, #131c33 0%, #0b1120 68%, #070b14 100%)',
    dot: 'rgba(148,163,184,0.12)',
    guide: 'rgba(148,163,184,0.10)',
    orbit: 'rgba(148,163,184,0.13)',
    label: '#e2e8f0',
    labelDim: '#475569',
    sub: '#94a3b8',
    nodeCore: '#0f172a',
    centerBg: 'rgba(11,17,32,0.88)',
    centerStroke: 'rgba(148,163,184,0.18)',
    centerShadow: 'none',
    hudBg: 'rgba(15,23,42,0.78)',
    hudBorder: 'rgba(148,163,184,0.16)',
    hudShadow: 'none',
    hudText: '#e2e8f0',
    hudSub: '#94a3b8',
    chordBase: '#38bdf8',
    pillBg: 'rgba(15,23,42,0.92)',
  } : {
    bg: 'radial-gradient(ellipse 80% 78% at 50% 48%, #ffffff 0%, #f8faff 56%, #eef2ff 100%)',
    dot: 'rgba(99,102,241,0.14)',
    guide: 'rgba(99,102,241,0.11)',
    orbit: 'rgba(99,102,241,0.16)',
    label: '#0f172a',
    labelDim: '#cbd5e1',
    sub: '#64748b',
    nodeCore: '#ffffff',
    centerBg: 'rgba(255,255,255,0.95)',
    centerStroke: 'rgba(99,102,241,0.22)',
    centerShadow: 'drop-shadow(0 6px 18px rgba(79,70,229,0.10))',
    hudBg: 'rgba(255,255,255,0.92)',
    hudBorder: '#e2e8f0',
    hudShadow: '0 2px 8px rgba(15,23,42,0.05)',
    hudText: '#0f172a',
    hudSub: '#64748b',
    chordBase: '#6366f1',
    pillBg: 'rgba(255,255,255,0.96)',
  };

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
    if (e.ba && e.ba.bad && !(e.ab && e.ab.bad)) {
      from = e.b; to = e.a; fromName = e.bName; toName = e.aName;
    } else if (activeId === e.b && e.ba) {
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

  // 概览态基础透明度: 链路越多越轻盈如丝, 有告警时健康链路退居幕后
  const overviewOpacity = layout.badEdges > 0
    ? (dark ? 0.06 : 0.07)
    : (layout.edges.length > 100 ? (dark ? 0.14 : 0.13) : (dark ? 0.28 : 0.26));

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
        borderRadius: isFs ? 0 : '12px',
        background: T.bg,
        border: `1px solid ${dark ? 'rgba(148,163,184,0.14)' : '#e2e8f0'}`,
        cursor: dragging ? 'grabbing' : 'grab',
        userSelect: 'none', touchAction: 'none',
        '@keyframes topoDash': { to: { strokeDashoffset: -24 } },
        '@keyframes topoPulse': {
          '0%, 100%': { transform: 'scale(1)', opacity: 0.75 },
          '50%': { transform: 'scale(1.65)', opacity: 0 },
        },
      }}
    >
      {/* 主向量拓扑 SVG */}
      <svg
        viewBox={`0 0 ${VB_W} ${VB_H}`}
        preserveAspectRatio="xMidYMid meet"
        style={{
          width: '100%', height: '100%', display: 'block',
          transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
          transformOrigin: 'center center',
          transition: dragging ? 'none' : 'transform 160ms ease-out',
        }}
      >
        <defs>
          <pattern id="topo-dot-grid" width="24" height="24" patternUnits="userSpaceOnUse">
            <circle cx="1.5" cy="1.5" r="1" fill={T.dot} />
          </pattern>
          <filter id="topo-glow-red" x="-40%" y="-40%" width="180%" height="180%">
            <feGaussianBlur stdDeviation="3.5" result="blur" />
            <feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge>
          </filter>
          <filter id="topo-glow-soft" x="-40%" y="-40%" width="180%" height="180%">
            <feGaussianBlur stdDeviation="2.5" result="blur" />
            <feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge>
          </filter>
        </defs>

        {/* 背景微点阵 */}
        <rect x={-VB_W} y={-VB_H} width={VB_W * 3} height={VB_H * 3} fill="url(#topo-dot-grid)" />

        {/* 精密极坐标辅助环(极克制, 衬托几何秩序感) */}
        <circle cx={CX} cy={CY} r={RING_R} fill="none" stroke={T.orbit} strokeWidth="1" />
        <circle cx={CX} cy={CY} r={RING_R - 22} fill="none" stroke={T.guide} strokeWidth="1" strokeDasharray="2 6" />
        <circle cx={CX} cy={CY} r={120} fill="none" stroke={T.guide} strokeWidth="0.75" strokeDasharray="2 8" />

        {/* 区域聚类轨道微弧 */}
        <g>
          {layout.regionArcs.map((arc) => (
            <path key={arc.id} d={arc.d} fill="none" stroke={arc.color} strokeWidth="3" strokeLinecap="round" opacity={activeId ? 0.16 : 0.42} />
          ))}
        </g>

        {/* 专线弦弧层 */}
        <g>
          {layout.edges.map((e) => {
            const isHoveredEdge = hoverEdge && hoverEdge.key === e.key;
            const isIncident = activeId && (e.a === activeId || e.b === activeId);
            const dimmed = (activeId && !isIncident) || (hoverEdge && !isHoveredEdge);
            const highlight = isHoveredEdge || isIncident || e.bad;
            const color = highlight
              ? latencyColor(e.avgDelay, e.bad, e.pending, dark)
              : (e.pending ? (dark ? '#475569' : '#cbd5e1') : T.chordBase);
            const width = isHoveredEdge ? 2.8 : (e.bad ? 2.3 : (isIncident ? 1.85 : 0.95));
            const opacity = isHoveredEdge ? 1 : (e.bad ? 0.96 : (isIncident ? 0.88 : (dimmed ? 0.03 : overviewOpacity)));

            return (
              <g key={e.key}>
                {/* 可见丝滑弦弧 */}
                <path
                  d={e.d}
                  fill="none"
                  stroke={color}
                  strokeWidth={width}
                  strokeOpacity={opacity}
                  strokeDasharray={e.bad ? '6 4' : undefined}
                  filter={e.bad ? 'url(#topo-glow-red)' : (isHoveredEdge ? 'url(#topo-glow-soft)' : undefined)}
                  style={{
                    transition: 'stroke-opacity 180ms ease, stroke-width 180ms ease',
                    animation: e.bad ? 'topoDash 1.2s linear infinite' : undefined,
                    pointerEvents: 'none',
                  }}
                />
                {/* 聚焦态沿链路流动的微光脉冲点(只对聚焦节点的链路渲染, 轻量丝滑) */}
                {isIncident && !e.pending && (
                  <circle r={e.bad ? 2.8 : 2.1} fill={color} opacity={0.95} style={{ pointerEvents: 'none' }}>
                    <animateMotion dur={e.bad ? '1.6s' : '2.6s'} repeatCount="indefinite" path={e.d} />
                  </circle>
                )}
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

        {/* 中心遥测徽标(既优雅收口圆心交汇, 又一眼给出全网/聚焦节点关键指标) */}
        {layout.nodes.length > 0 && (
        <g style={{ pointerEvents: 'none', filter: T.centerShadow }}>
          <circle cx={CX} cy={CY} r={58} fill={T.centerBg} stroke={T.centerStroke} strokeWidth="1.2" />
          <circle cx={CX} cy={CY} r={51} fill="none" stroke={layout.badEdges > 0 ? 'rgba(225,29,72,0.38)' : (dark ? 'rgba(16,185,129,0.28)' : 'rgba(99,102,241,0.28)')} strokeWidth="1" strokeDasharray="3 4" />
          {activeNode && peerInfo ? (
            <>
              <text x={CX} y={CY - 14} textAnchor="middle" fill={T.sub} fontSize="10" fontWeight="600" letterSpacing="0.06em">
                {activeNode.region ? activeNode.region.label : '聚焦节点'}
              </text>
              <text x={CX} y={CY + 4} textAnchor="middle" fill={T.label} fontSize="12.5" fontWeight="700" fontFamily={mono}>
                {activeNode.name.length > 13 ? `${activeNode.name.slice(0, 12)}…` : activeNode.name}
              </text>
              <text x={CX} y={CY + 22} textAnchor="middle" fill={peerInfo.badCnt > 0 ? '#fb7185' : '#34d399'} fontSize="11" fontWeight="700" fontFamily={mono}>
                {peerInfo.badCnt > 0 ? `${peerInfo.badCnt} 条异常` : (peerInfo.avg ? `均 ${fmtDelay(peerInfo.avg)}` : `${peerInfo.links} 条直连`)}
              </text>
            </>
          ) : (
            <>
              <text x={CX} y={CY - 13} textAnchor="middle" fill={T.label} fontSize="22" fontWeight="800" fontFamily={mono}>
                {layout.nodes.length}
              </text>
              <text x={CX} y={CY + 5} textAnchor="middle" fill={T.sub} fontSize="10.5" fontWeight="600">
                {layout.isGroupView ? '网络分组' : '全互联节点'}
              </text>
              <text x={CX} y={CY + 23} textAnchor="middle" fill={layout.badEdges > 0 ? '#fb7185' : '#10b981'} fontSize="10.5" fontWeight="700">
                {layout.badEdges > 0
                  ? `${layout.badEdges} 条异常`
                  : (layout.avgRtt ? `全网均 ${fmtDelay(layout.avgRtt)}` : '全网正常')}
              </text>
            </>
          )}
        </g>
        )}

        {/* 精密节点与外向放射标签层(文字永远向外延展, 零重叠) */}
        <g>
          {layout.nodes.map((n) => {
            const isSelf = activeId === n.id;
            const isPeer = !!(peerInfo && peerInfo.map[n.id]);
            const dimmed = !!activeId && !isSelf && !isPeer;
            const statusColor = n.bad ? '#f43f5e' : (n.badLinkCnt > 0 ? '#fb7185' : n.region.color);
            const rNode = n.isGroup ? 16 : (isSelf ? 12.5 : 9.5);

            // 外向标签几何定位: 严格沿半径向外推开, 绝不进入连线内部
            const cos = Math.cos(n.angle);
            const sin = Math.sin(n.angle);
            const isTopBottom = Math.abs(cos) < 0.16;
            const lblDist = rNode + (isTopBottom ? 15 : 14);
            const lx = n.x + lblDist * cos;
            const ly = n.y + lblDist * sin + (isTopBottom ? (sin < 0 ? -2 : 8) : 4);
            const anchor = isTopBottom ? 'middle' : (cos > 0 ? 'start' : 'end');
            const peer = peerInfo && peerInfo.map[n.id];

            return (
              <g
                key={n.id}
                data-topo-interactive="1"
                style={{ cursor: 'pointer', opacity: dimmed ? 0.25 : (n.ctx ? 0.65 : 1), transition: 'opacity 180ms ease' }}
                onMouseEnter={() => {
                  setHoverNode(n.id);
                  if (n.addr) asnLookup(n.addr).then(() => setAsnTick((t) => t + 1)).catch(() => {});
                }}
                onMouseLeave={() => setHoverNode((cur) => (cur === n.id ? '' : cur))}
                onClick={() => handleNodeClick(n)}
              >
                {/* 故障/聚焦节点呼吸光环 */}
                {(n.bad || isSelf) && (
                  <circle
                    cx={n.x} cy={n.y} r={rNode + 5}
                    fill="none" stroke={n.bad ? '#f43f5e' : statusColor} strokeWidth="1.5"
                    style={{
                      transformOrigin: `${n.x}px ${n.y}px`,
                      animation: 'topoPulse 2.2s ease-out infinite',
                    }}
                  />
                )}
                {/* 外层柔和光晕 */}
                <circle cx={n.x} cy={n.y} r={rNode + 4} fill={statusColor} opacity={isSelf ? 0.28 : 0.14} />
                {/* 节点外环 + 深色/浅色核心 + 状态内点 */}
                <circle cx={n.x} cy={n.y} r={rNode} fill={T.nodeCore} stroke={statusColor} strokeWidth={isSelf ? 2.8 : 2.2} />
                <circle cx={n.x} cy={n.y} r={isSelf ? 4.5 : 3.4} fill={n.bad ? '#f43f5e' : (n.badLinkCnt > 0 ? '#fbbf24' : '#10b981')} />

                {/* 节点外向标签 */}
                <text
                  x={lx} y={ly}
                  textAnchor={anchor}
                  fill={isSelf ? statusColor : (dimmed ? T.labelDim : T.label)}
                  fontSize={isSelf ? 12.5 : 11.5}
                  fontWeight={isSelf || isPeer ? 700 : 600}
                  letterSpacing="0.01em"
                >
                  {n.name}
                </text>

                {/* 聚焦态在每个对端名称下方/旁显示实时直连 RTT 微标签 */}
                {peer && (peer.ms != null || peer.bad) && (
                  <text
                    x={lx}
                    y={ly + (isTopBottom ? (sin < 0 ? -15 : 15) : 14)}
                    textAnchor={anchor}
                    fill={latencyColor(peer.ms, peer.bad, false, dark)}
                    fontSize="10.5"
                    fontWeight="700"
                    fontFamily={mono}
                  >
                    {peer.bad ? '告警 · ' : ''}{fmtDelay(peer.ms)}
                  </text>
                )}
              </g>
            );
          })}
        </g>
      </svg>

      {/* 空筛选提示(例如勾选「只看异常」但当前全网健康) */}
      {layout.nodes.length === 0 && (
        <Box sx={{
          position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column',
          alignItems: 'center', justifyContent: 'center', pointerEvents: 'none', gap: 1,
        }}>
          <Box sx={{ width: 12, height: 12, borderRadius: '50%', bgcolor: '#10b981', boxShadow: '0 0 16px #10b981' }} />
          <Typography sx={{ fontSize: 14, fontWeight: 600, color: T.hudText }}>
            {state.badOnly ? '当前时间窗口内无异常节点或链路' : '当前筛选条件下没有匹配的节点'}
          </Typography>
        </Box>
      )}

      {/* 左上角轻量态势 HUD */}
      <Box
        data-topo-interactive="1"
        sx={{
          position: 'absolute', top: 12, left: 12, px: 1.5, py: 0.75, borderRadius: '10px',
          bgcolor: T.hudBg, border: `1px solid ${T.hudBorder}`, boxShadow: T.hudShadow, backdropFilter: 'blur(10px)',
          display: 'flex', alignItems: 'center', gap: 1.25, flexWrap: 'wrap', maxWidth: 'calc(100% - 140px)',
        }}
      >
        <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
          <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: layout.badEdges > 0 ? '#f43f5e' : '#10b981', boxShadow: layout.badEdges > 0 ? '0 0 8px #f43f5e' : '0 0 8px #10b981' }} />
          <Typography sx={{ fontSize: 12, fontWeight: 700, color: T.hudText }}>
            {layout.badEdges > 0 ? `${layout.badEdges} 条异常专线` : '全网骨干正常'}
          </Typography>
        </Box>
        <Typography sx={{ fontSize: 11.5, color: T.hudSub, fontFamily: mono, display: { xs: 'none', sm: 'inline' } }}>
          {layout.nodes.length} 节点 · {layout.edges.length} 双向 ({layout.totalDirLinks} 单向)
        </Typography>
        <Typography sx={{ fontSize: 11, color: T.hudSub, fontFamily: mono, display: { xs: 'inline', sm: 'none' } }}>
          {layout.nodes.length} 节点
        </Typography>
        {activeNode && !layout.isGroupView && (
          <Typography
            component="button"
            onClick={() => onSelectNode && onSelectNode(activeNode.addr)}
            sx={{
              border: 'none', bgcolor: 'rgba(99,102,241,0.18)', color: dark ? '#a5b4fc' : '#4f46e5',
              fontSize: 11, fontWeight: 700, px: 1, py: '2px', borderRadius: '6px', cursor: 'pointer',
            }}
          >
            已聚焦: {activeNode.name} ×
          </Typography>
        )}
      </Box>

      {/* 右上角画布微控制条: 缩放 / 重置 / 深浅切换 / 全屏 */}
      <Box
        data-topo-interactive="1"
        sx={{
          position: 'absolute', top: 12, right: 12, p: '3px', borderRadius: '10px',
          bgcolor: T.hudBg, border: `1px solid ${T.hudBorder}`, boxShadow: T.hudShadow, backdropFilter: 'blur(10px)',
          display: 'flex', alignItems: 'center', gap: '2px',
        }}
      >
        {[
          ['放大', <AddIcon sx={{ fontSize: 16 }} />, () => setZoom((z) => Math.min(2.8, Number((z * 1.18).toFixed(2))))],
          ['缩小', <RemoveIcon sx={{ fontSize: 16 }} />, () => setZoom((z) => Math.max(0.65, Number((z * 0.85).toFixed(2))))],
          ['重置视图', <RestartAltIcon sx={{ fontSize: 16 }} />, resetView],
          [dark ? '切换浅色画布' : '切换深色画布', dark ? <LightModeOutlinedIcon sx={{ fontSize: 16 }} /> : <DarkModeOutlinedIcon sx={{ fontSize: 16 }} />, toggleDark],
          [isFs ? '退出全屏' : '全屏查看', isFs ? <FullscreenExitIcon sx={{ fontSize: 16 }} /> : <FullscreenIcon sx={{ fontSize: 16 }} />, toggleFs],
        ].map(([tip, icon, fn]) => (
          <Tooltip key={tip} title={tip} arrow>
            <IconButton size="small" onClick={fn} aria-label={tip}
              sx={{ color: T.hudSub, p: '5px', '&:hover': { color: T.hudText, bgcolor: dark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.06)' } }}>
              {icon}
            </IconButton>
          </Tooltip>
        ))}
      </Box>

      {/* 底部极简图例: 区域色标 + 延迟色阶 */}
      <Box
        data-topo-interactive="1"
        sx={{
          position: 'absolute', bottom: 10, left: 12, right: 12,
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, flexWrap: 'wrap',
          pointerEvents: 'none',
        }}
      >
        <Box sx={{
          display: 'inline-flex', alignItems: 'center', gap: 1.25, flexWrap: 'wrap',
          px: 1.25, py: 0.5, borderRadius: '8px', bgcolor: T.hudBg, border: `1px solid ${T.hudBorder}`, boxShadow: T.hudShadow, backdropFilter: 'blur(8px)',
        }}>
          {activeRegions.map((reg) => (
            <Box key={reg.id} sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
              <Box sx={{ width: 7, height: 7, borderRadius: '50%', bgcolor: reg.color }} />
              <Typography sx={{ fontSize: 11, color: T.hudSub, fontWeight: 600 }}>{reg.label}</Typography>
            </Box>
          ))}
        </Box>
        <Box sx={{
          display: { xs: 'none', sm: 'inline-flex' }, alignItems: 'center', gap: 1.25,
          px: 1.25, py: 0.5, borderRadius: '8px', bgcolor: T.hudBg, border: `1px solid ${T.hudBorder}`, boxShadow: T.hudShadow, backdropFilter: 'blur(8px)',
        }}>
          {(dark
            ? [['<30ms', '#34d399'], ['30-80ms', '#38bdf8'], ['80-150ms', '#818cf8'], ['≥150ms', '#fbbf24'], ['告警', '#fb7185']]
            : [['<30ms', '#059669'], ['30-80ms', '#0284c7'], ['80-150ms', '#4f46e5'], ['≥150ms', '#d97706'], ['告警', '#e11d48']]
          ).map(([lbl, c]) => (
            <Box key={lbl} sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
              <Box sx={{ width: 10, height: 2, borderRadius: 1, bgcolor: c }} />
              <Typography sx={{ fontSize: 10.5, color: T.hudSub, fontFamily: mono }}>{lbl}</Typography>
            </Box>
          ))}
        </Box>
      </Box>

      {/* 玻璃态悬浮提示卡(节点 / 双向链路) */}
      {(hoverEdge || (hoverNode && layout.nodeMap[hoverNode])) && (
        <Box
          sx={{
            position: 'absolute',
            left: Math.min(Math.max(mousePos.x + 14, 12), (wrapRef.current ? wrapRef.current.clientWidth - 250 : 600)),
            top: Math.min(Math.max(mousePos.y + 14, 52), (wrapRef.current ? wrapRef.current.clientHeight - 130 : 400)),
            pointerEvents: 'none', zIndex: 20, minWidth: 200, maxWidth: 260,
            px: 1.5, py: 1.1, borderRadius: '10px',
            bgcolor: 'rgba(15,23,42,0.94)', color: '#e2e8f0',
            border: '1px solid rgba(148,163,184,0.22)', boxShadow: '0 12px 32px rgba(0,0,0,0.45)',
            backdropFilter: 'blur(12px)',
          }}
        >
          {hoverEdge ? (
            hoverEdge.isGroup ? (
              <>
                <Typography sx={{ fontSize: 12.5, fontWeight: 700, mb: 0.5 }}>{hoverEdge.aName} ↔ {hoverEdge.bName}</Typography>
                <Typography sx={{ fontSize: 11.5, color: '#94a3b8' }}>
                  跨组链路 {hoverEdge.total} 条 · {hoverEdge.badCount > 0 ? <b style={{ color: '#fb7185' }}>异常 {hoverEdge.badCount} 条</b> : <span style={{ color: '#34d399' }}>全部正常</span>}
                </Typography>
              </>
            ) : (
              <>
                <Typography sx={{ fontSize: 12.5, fontWeight: 700, mb: 0.6 }}>{hoverEdge.aName} ↔ {hoverEdge.bName}</Typography>
                {hoverEdge.ab && (
                  <Typography sx={{ fontSize: 11.5, fontFamily: mono, color: hoverEdge.ab.bad ? '#fb7185' : '#cbd5e1', lineHeight: 1.6 }}>
                    → {fmtDelay(hoverEdge.ab.delay)} · 丢包 {hoverEdge.ab.loss != null ? `${hoverEdge.ab.loss.toFixed(1)}%` : '-'} {hoverEdge.ab.bad ? '⚠' : ''}
                  </Typography>
                )}
                {hoverEdge.ba && (
                  <Typography sx={{ fontSize: 11.5, fontFamily: mono, color: hoverEdge.ba.bad ? '#fb7185' : '#cbd5e1', lineHeight: 1.6 }}>
                    ← {fmtDelay(hoverEdge.ba.delay)} · 丢包 {hoverEdge.ba.loss != null ? `${hoverEdge.ba.loss.toFixed(1)}%` : '-'} {hoverEdge.ba.bad ? '⚠' : ''}
                  </Typography>
                )}
                <Typography sx={{ fontSize: 10.5, color: '#64748b', mt: 0.6 }}>点击连线查看完整告警诊断</Typography>
              </>
            )
          ) : (() => {
            const n = layout.nodeMap[hoverNode];
            const asn = n.addr ? asnCached(n.addr) : null;
            return (
              <>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: 0.4 }}>
                  <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: n.bad ? '#f43f5e' : n.region.color }} />
                  <Typography sx={{ fontSize: 13, fontWeight: 700 }}>{n.name}</Typography>
                </Box>
                {n.isGroup ? (
                  <Typography sx={{ fontSize: 11.5, color: '#94a3b8' }}>
                    成员 {n.count} 个（探测 {n.probes}）· 点击下钻
                  </Typography>
                ) : (
                  <>
                    <Typography sx={{ fontSize: 11.5, fontFamily: mono, color: '#94a3b8' }}>{n.addr}</Typography>
                    <Typography sx={{ fontSize: 11.5, color: n.bad ? '#fb7185' : '#34d399', mt: 0.25 }}>
                      {n.bad ? '节点不可达' : `${n.region.label} · ${n.source ? '探测节点' : '被测目标'}`}
                    </Typography>
                    {asn && <Typography sx={{ fontSize: 11, color: '#a5b4fc', mt: 0.25 }}>{asnShort(asn)}</Typography>}
                    <Typography sx={{ fontSize: 10.5, color: '#64748b', mt: 0.5 }}>点击锁定聚焦该节点直连专线</Typography>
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
