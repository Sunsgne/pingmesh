import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { GlobalStyles, Popover, ThemeProvider, styled, useMediaQuery } from '@mui/material';
import { ListFilter, Search } from 'lucide-react';
import { EmptyState, Spinner } from '../components/ui';
import PingChartDialog from '../components/PingChartDialog';
import { Button } from '../components/shadcn/button';
import { Dot, Segmented, Tag } from '../components/shadcn/primitives';
import { DEFAULT_PRESETS, TopbarTime } from '../components/TimeFilter';
import { useApp } from '../boot';
import LinkPanel from './pingmesh/LinkPanel';
import { delayLevel, delayRisePct, fmtMs, getJSON, meshQueryString, nodeName, proxyMeshUrl, runPool, sourceNodes } from '../api';
import { diagnoseMatrixCells } from '../matrixDiagnose';
import { BAD_BG, GREENS, METRIC_ABS, METRIC_DRIFT, METRIC_JITTER, METRIC_LOSS, WARN_BG, cellFault, cellHeat, cellText } from '../meshCell';
import { useOpenEvents } from '../lib/faults';
import { REGIONS, regionOf, sortByRegion } from '../lib/regions';
import { mono, palette, shadowLg } from '../theme';
import { cn } from '../lib/utils';

const PRESETS = [...DEFAULT_PRESETS, { v: 10080, label: '7天' }];
const ZOOMS = [
  { v: 'std', label: '标准', title: '较大格子，显示节点 IP' },
  { v: 'compact', label: '紧凑', title: '较小格子，隐藏 IP' },
  { v: 'heat', label: '一屏', title: '按屏幕大小缩放，一屏看完' },
];
const METRICS = [
  { v: METRIC_ABS, label: '延迟', title: '平均延迟' },
  { v: METRIC_LOSS, label: '丢包', title: '平均丢包率' },
  { v: METRIC_JITTER, label: '抖动', title: '平均抖动' },
  { v: METRIC_DRIFT, label: '较基线', title: '与各链路自身基线相差多少毫秒' },
];
const LEGENDS = {
  [METRIC_ABS]: ['< 15 ms', '15–50', '50–100', '> 100'],
  [METRIC_JITTER]: ['< 1 ms', '1–5', '5–10', '> 10'],
  [METRIC_LOSS]: ['丢包低于 5%'],
  [METRIC_DRIFT]: ['接近基线'],
};
const UNIT_HINT = { [METRIC_ABS]: '单位毫秒', [METRIC_JITTER]: '单位毫秒', [METRIC_DRIFT]: '单位毫秒', [METRIC_LOSS]: '单位百分比' };

function readMetric() {
  try {
    const m = localStorage.getItem('mesh-metric');
    return METRICS.some((x) => x.v === m) ? m : METRIC_ABS;
  } catch (e) { return METRIC_ABS; }
}

function readZoom() {
  let z = 'heat';
  try { z = localStorage.getItem('mesh-density') || 'heat'; } catch (e) { /* 隐私模式 */ }
  return z === 'heat' || z === 'compact' || z === 'std' ? z : 'heat';
}
// 从「报警记录」带 ?start=&end= 进来时回放对应时段
function readReplay() {
  const sp = new URLSearchParams(window.location.search);
  const [start, end] = [sp.get('start'), sp.get('end')];
  return start && end ? { start: start.substring(0, 16), end: end.substring(0, 16) } : null;
}
function readMeshOnly() {
  try { return localStorage.getItem('mesh-only') === '1'; } catch (e) { return false; }
}

function buildTopo(cfg, meshOnly) {
  const sources = sortByRegion(sourceNodes(cfg), (n) => n.Name || n.Addr);
  const meshAddrs = {};
  sources.forEach((s) => { meshAddrs[s.Addr] = true; });
  const targetSet = {};
  sources.forEach((s) => {
    targetSet[s.Addr] = true;
    (s.Ping || []).forEach((t) => {
      if (meshOnly && !meshAddrs[t]) return;
      targetSet[t] = true;
    });
  });
  let targets = [];
  const seen = {};
  sources.forEach((s) => {
    if (targetSet[s.Addr] && !seen[s.Addr]) {
      seen[s.Addr] = true;
      targets.push(s.Addr);
    }
  });
  if (!meshOnly) {
    const extras = Object.keys(targetSet).filter((t) => !seen[t]);
    extras.sort((a, b) => {
      const na = nodeName(cfg, a); const nb = nodeName(cfg, b);
      if (na === nb) return a < b ? -1 : 1;
      return na < nb ? -1 : 1;
    });
    targets = targets.concat(extras);
  }
  return { sources, targets };
}

const PANEL_MIN_WIDTH = 1200; // 再窄就放不下侧边详情, 直接打开曲线弹窗

function computeFit(wrap, cols, rows, zoom, compact) {
  const gap = zoom === 'std' ? 4 : zoom === 'compact' ? 3 : 2;
  const rowW = compact ? 92 : (zoom === 'std' ? 128 : 108);
  const headH = zoom === 'heat' ? 100 : (zoom === 'compact' ? 34 : 42);
  const [minW, maxW, minH, maxH] = zoom === 'heat' ? [24, 96, 22, 64] : zoom === 'compact' ? [44, 110, 36, 90] : [56, 140, 48, 120];
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const cellW = clamp(Math.floor((wrap.clientWidth - 16 - rowW - gap * (cols + 1)) / cols), compact ? Math.max(minW, 32) : minW, maxW);
  // 窄屏随页面滚动, 没有固定高度可分配
  const cellH = compact ? Math.max(minH, 32) : clamp(Math.floor((wrap.clientHeight - 16 - headH - gap * (rows + 1)) / rows), minH, maxH);
  const cell = Math.min(cellW, cellH);
  const font = cell >= 72 ? 13 : cell >= 30 ? 11.5 : cell >= 26 ? 10.5 : 10;
  const radius = zoom === 'heat' ? 4 : zoom === 'compact' ? 5 : 7;
  return { cellW, cellH, rowW, gap, font, radius, headH, zoom };
}

function cellTip(srcName, dstName, c) {
  const rise = delayRisePct(c.avgdelay, c.baseline);
  const base = Number(c.baseline) || 0;
  const riseTxt = rise == null
    ? (base > 0 ? '' : '\n基线采集中（样本不足）')
    : ('\n相对基线 ' + (rise >= 0 ? '+' : '') + rise.toFixed(0) + '% · Δ'
      + (c.avgdelay - base >= 0 ? '+' : '') + Math.round(c.avgdelay - base) + 'ms (基线 ' + fmtMs(base) + 'ms)');
  return srcName + ' → ' + dstName
    + '\n延迟 ' + fmtMs(c.avgdelay) + 'ms · 丢包率 ' + c.loss.toFixed(1) + '%'
    + '\n最大 ' + fmtMs(c.maxdelay) + 'ms · 抖动 ' + fmtMs(c.jitter || 0) + 'ms · 采样 ' + c.points + ' 次'
    + riseTxt + '\n' + c.lastcheck;
}

const fsStyles = (
  <GlobalStyles styles={{
    'main:fullscreen': { background: palette.bg, overflowY: 'auto', height: '100vh !important' },
  }} />
);

const noHover = { transform: 'none', boxShadow: 'none', filter: 'none' };
const meshSx = {
  '--mesh-cell-w': '96px', '--mesh-cell-h': '96px', '--mesh-row': '132px', '--mesh-gap': '4px', '--mesh-font': '12.5px', '--mesh-radius': '7px', '--mesh-head': '42px',
  overflow: 'auto', WebkitOverflowScrolling: 'touch',
  '&::-webkit-scrollbar': { height: 8 },
  '&::-webkit-scrollbar-thumb': { background: '#cbd5e1', borderRadius: 999 },
  '& .mesh-table': { borderCollapse: 'separate', borderSpacing: 'var(--mesh-gap)', tableLayout: 'fixed', width: 'max-content', textAlign: 'left', m: '0 auto' },
  // 表头内边距计入列宽, 否则每列比数据格宽 8px, 多节点时整表溢出右侧
  '& .mesh-table th': { fontSize: 11.5, color: palette.text2, fontWeight: 600, p: '4px', whiteSpace: 'nowrap', boxSizing: 'border-box' },
  '& .mesh-table th.col-h': {
    textAlign: 'center', width: 'var(--mesh-cell-w)', minWidth: 'var(--mesh-cell-w)', maxWidth: 'var(--mesh-cell-w)',
    height: 'var(--mesh-head)', overflow: 'hidden', textOverflow: 'ellipsis', verticalAlign: 'bottom',
  },
  '& .mesh-table th.col-h .col-name': { display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 11.5, fontWeight: 600, fontFamily: mono, color: palette.text2 },
  '& .mesh-table th.col-h .col-ip': { display: 'block', fontWeight: 400, fontSize: 10, color: palette.text3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  '& .mesh-table th.row-h': { textAlign: 'right', pr: '12px', width: 'var(--mesh-row)', minWidth: 'var(--mesh-row)', maxWidth: 'var(--mesh-row)', height: 'var(--mesh-cell-h)' },
  // 横向滚动时源节点列固定在左侧
  '& .mesh-table th.row-h, & .mesh-table th.corner': { position: 'sticky', left: 0, zIndex: 3, background: '#fff' },
  '& .mesh-table th.row-h .src-name': { fontWeight: 600, fontFamily: mono, fontSize: 11.5, display: 'block', color: palette.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  '& .mesh-table th.row-h .src-ip': { display: 'block', fontWeight: 400, fontSize: 10, color: palette.text3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  '& .mesh-table th.corner': { textAlign: 'right', pr: '12px', color: palette.text3, fontSize: 11, fontWeight: 600, letterSpacing: '.02em', height: 'var(--mesh-head)' },
  '& .mesh-table td': { width: 'var(--mesh-cell-w)', minWidth: 'var(--mesh-cell-w)', maxWidth: 'var(--mesh-cell-w)', p: 0 },
  '& .mono': { fontFamily: mono },
  '& .mesh-cell': {
    width: '100%', height: 'var(--mesh-cell-h)', borderRadius: 'var(--mesh-radius)', textAlign: 'center',
    fontSize: 'var(--mesh-font)', fontWeight: 500, fontFamily: mono, cursor: 'pointer', color: palette.text,
    transition: 'transform .1s ease, box-shadow .1s ease, filter .1s ease', position: 'relative',
    fontVariantNumeric: 'tabular-nums', boxSizing: 'border-box', overflow: 'hidden',
    display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
    gap: '1px', lineHeight: 1.1, p: '2px 1px',
  },
  '& .mesh-cell:hover': { transform: 'scale(1.08)', boxShadow: shadowLg, zIndex: 5, filter: 'brightness(.97)' },
  '& .mesh-cell.na': { background: '#f4f6fa', color: palette.text3, cursor: 'default', fontWeight: 500, boxShadow: 'none' },
  '& .mesh-cell.na:hover': noHover,
  '& .mesh-cell.self': {
    background: '#f1f3f5',
    cursor: 'default', color: 'transparent', fontSize: 0, boxShadow: 'none',
  },
  '& .mesh-cell.self:hover': noHover,
  '& .mesh-cell.anom': { fontWeight: 700 },
  '& .mesh-cell.sel': { outline: `2px solid ${palette.text}`, outlineOffset: '0px', zIndex: 4 },
  '& .mesh-cell.sel.anom': { outlineColor: palette.red },
  // 矩阵故障点聚焦高亮
  '& .mesh-cell.dim': { opacity: 0.2, filter: 'grayscale(0.4)' },
  '& .mesh-cell.hl': { boxShadow: '0 0 0 2px #fff, 0 0 0 4px #ef4444', zIndex: 4 },
  '& .mesh-cell.hl-axis': { boxShadow: 'inset 0 0 0 2px rgba(239,68,68,.45)' },
  '& .mesh-table th.hl-head': { background: '#fef2f2 !important', borderRadius: '6px' },
  '& .mesh-table th.hl-head .col-name, & .mesh-table th.hl-head .src-name': { color: '#b91c1c' },
  '&.mesh-zoom-compact .mesh-table th.col-h .col-ip, &.mesh-zoom-compact .mesh-table th.row-h .src-ip': { display: 'none' },
  '&.mesh-zoom-compact .mesh-table th.col-h .col-name': { fontSize: 10.5 },
  '&.mesh-zoom-compact .mesh-table th.row-h .src-name': { fontSize: 11 },
  '&.mesh-zoom-heat .mesh-table th.col-h': { height: 'var(--mesh-head)', verticalAlign: 'bottom', pb: '6px' },
  '&.mesh-zoom-heat .mesh-table th.col-h .col-name': {
    writingMode: 'vertical-rl', transform: 'rotate(180deg)', maxHeight: 'calc(var(--mesh-head) - 8px)', m: '0 auto', fontSize: 11, fontWeight: 500,
    letterSpacing: '.02em', whiteSpace: 'nowrap',
  },
  '&.mesh-zoom-heat .mesh-table th.col-h .col-ip, &.mesh-zoom-heat .mesh-table th.row-h .src-ip': { display: 'none' },
  '&.mesh-zoom-heat .mesh-table th.row-h .src-name': { fontSize: 11 },
  '&.mesh-zoom-heat .mesh-cell': { cursor: 'pointer', gap: 0 },
  '&.mesh-zoom-heat .mesh-cell:hover': { transform: 'scale(1.28)' },
  '&.mesh-zoom-heat .mesh-cell.na:hover, &.mesh-zoom-heat .mesh-cell.self:hover': noHover,
  '&.mesh-zoom-heat .mesh-cell.self': { fontSize: 0 },
  // 尊重系统「减少动态效果」偏好: 关闭悬停缩放/过渡, 避免前庭不适
  '@media (prefers-reduced-motion: reduce)': {
    '& .mesh-cell': { transition: 'none' },
    '& .mesh-cell:hover': { transform: 'none' },
    '&.mesh-zoom-heat .mesh-cell:hover': { transform: 'none' },
  },
  // 手机: 行头只留节点名(放在最后, 覆盖前面各档位的规则)
  '@media (max-width:600px)': {
    '& .mesh-table th.row-h': { pr: '6px' },
    '& .mesh-table th.row-h .src-name': { fontSize: 10.5 },
    '& .mesh-table th.row-h .src-ip': { display: 'none' },
  },
};

export default function Pingmesh({ config, isAdmin }) {
  const [cfg, setCfg] = useState(config);
  const compact = useMediaQuery('(max-width:900px)');
  const [mins, setMins] = useState(15);
  const [custom, setCustom] = useState(readReplay);
  const [region, setRegion] = useState('');
  const [pop, setPop] = useState(null); // { el, kind: 'fault' | 'more' }
  const [zoom, setZoom] = useState(readZoom);
  const [meshOnly, setMeshOnly] = useState(readMeshOnly);
  const [meshData, setMeshData] = useState({});
  const [rendered, setRendered] = useState(false);
  const [loading, setLoading] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [isFs, setIsFs] = useState(false);
  const [chart, setChart] = useState(null);
  const [sel, setSel] = useState(null); // 侧边详情当前链路 {src, dst}
  const [dataTick, setDataTick] = useState(0);
  const { navigate } = useApp();
  const [fit, setFit] = useState(null);
  const [, setResizeTick] = useState(0);
  const [diagMode, setDiagMode] = useState('window'); // 'window' | 'alert'
  const [alertDiag, setAlertDiag] = useState(null);
  const [alertDiagLoading, setAlertDiagLoading] = useState(false);
  const [focusIdx, setFocusIdx] = useState(-1);
  const [badRowsOnly, setBadRowsOnly] = useState(false);
  const [nodeFilter, setNodeFilter] = useState('');
  const [metric, setMetric] = useState(readMetric);

  const rootRef = useRef(null);
  const wrapRef = useRef(null);
  const cfgRef = useRef(config);
  const queryRef = useRef({ mins: 15, custom: null });
  const chartRef = useRef(null);
  chartRef.current = chart;

  const { sources: allSources, targets: allTargets } = useMemo(() => buildTopo(cfg, meshOnly), [cfg, meshOnly]);

  const loadSeq = useRef(0);
  const loadCtrl = useRef(null);
  const load = useCallback((q = queryRef.current, { refreshConfig = false, fresh = false } = {}) => {
    const my = ++loadSeq.current;
    if (loadCtrl.current) loadCtrl.current.abort();
    const ctrl = new AbortController();
    loadCtrl.current = ctrl;
    const windowChanged = q !== queryRef.current;
    if (windowChanged) setMeshData({});
    queryRef.current = q;
    setLoading(true);
    const cfgPromise = refreshConfig
      ? getJSON('/api/config.json', { signal: ctrl.signal }).then((ncfg) => { cfgRef.current = ncfg; setCfg(ncfg); return ncfg; }, () => cfgRef.current)
      : Promise.resolve(cfgRef.current);
    cfgPromise.then(async (c) => {
      if (my !== loadSeq.current || ctrl.signal.aborted) return;
      const srcs = sourceNodes(c);
      if (srcs.length === 0) { setLoading(false); return; }
      const qMins = q.custom ? null : q.mins;
      const longWin = !!q.custom || (q.mins || 0) >= 1440;
      const qs = meshQueryString(qMins, q.custom);
      const baseTimeout = ((c.Base && c.Base.Timeout) || 5) * 1000;
      const timeout = longWin ? Math.max(baseTimeout, 30000) : Math.max(baseTimeout, 12000);
      const bffUrl = '/api/mesh/matrix.json' + qs + (fresh ? (qs ? '&fresh=1' : '?fresh=1') : '');

      // 优先走单一 BFF 聚合端点（1 次 gzip 请求拿全网 N 行 + 服务端根因诊断），失败再优雅降级回旧代理扇出
      try {
        const res = await getJSON(bffUrl, { timeout, signal: ctrl.signal });
        if (my !== loadSeq.current || ctrl.signal.aborted) return;
        if (res && res.rows) {
          const nextRows = { ...res.rows };
          (res.failed || []).forEach((addr) => { nextRows[addr] = { error: true }; });
          setMeshData(nextRows);
          setDataTick((t) => t + 1);
          if (res.diagnosis) setAlertDiag(res.diagnosis);
          setRendered(true);
          setLoading(false);
          return;
        }
      } catch (e) {
        if (e && e.name === 'AbortError' && ctrl.signal.aborted) return;
      }

      // 降级路径（兼容旧版后端）
      const proxySec = longWin ? 30 : 0;
      const nextRows = {};
      let flushTimer = null;
      const flush = () => {
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
        if (my !== loadSeq.current) return;
        setMeshData((prev) => (windowChanged ? { ...nextRows } : { ...prev, ...nextRows }));
        setRendered(true);
      };
      runPool(srcs, 6, async (s) => {
        const url = s.Addr === c.Addr
          ? '/api/pingmesh.json' + qs
          : proxyMeshUrl(s.Addr, c.Port, qMins, q.custom, proxySec);
        let row;
        try {
          row = await getJSON(url, { timeout, signal: ctrl.signal });
        } catch (e) {
          if (e && e.name === 'AbortError' && ctrl.signal.aborted) return;
          row = { error: true };
        }
        if (my !== loadSeq.current) return;
        nextRows[s.Addr] = row;
        if (!flushTimer) flushTimer = setTimeout(flush, 150);
      }, { signal: ctrl.signal }).then(() => {
        if (my !== loadSeq.current) return;
        flush();
        setLoading(false);
      });
    });
  }, []);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    const focus = new URLSearchParams(window.location.search).get('node');
    if (focus) setNodeFilter(focus);
    load({ mins: 15, custom });
    return () => { if (loadCtrl.current) loadCtrl.current.abort(); };
  }, [load]); // eslint-disable-line react-hooks/exhaustive-deps

  const fetchAlertDiag = useCallback(() => {
    setAlertDiagLoading(true);
    getJSON('/api/matrix/diagnose.json', { timeout: 15000 })
      .then((res) => { if (res && res.diagnosis) setAlertDiag(res.diagnosis); })
      .catch(() => {})
      .finally(() => setAlertDiagLoading(false));
  }, []);

  useEffect(() => {
    if (diagMode === 'alert') fetchAlertDiag();
    setFocusIdx(-1);
  }, [diagMode, fetchAlertDiag]);

  useEffect(() => {
    try { localStorage.setItem('mesh-density', zoom); } catch (e) { /* 隐私模式 */ }
  }, [zoom]);

  useEffect(() => {
    if (!autoRefresh) return undefined;
    const timer = setInterval(() => {
      // 历史图弹窗打开时暂停刷新, 避免背后矩阵重绘拖慢鼠标
      if (chartRef.current || document.hidden) return;
      loadRef.current();
    }, 60000);
    return () => clearInterval(timer);
  }, [autoRefresh]);

  useEffect(() => {
    const onResize = () => setResizeTick((t) => t + 1);
    const ro = new ResizeObserver(onResize);
    if (wrapRef.current) ro.observe(wrapRef.current);
    let fsTimer = null;
    const onFs = () => {
      setIsFs(!!(document.fullscreenElement || document.webkitFullscreenElement));
      clearTimeout(fsTimer);
      fsTimer = setTimeout(() => { setRendered(true); onResize(); }, 50);
    };
    window.addEventListener('resize', onResize);
    document.addEventListener('fullscreenchange', onFs);
    document.addEventListener('webkitfullscreenchange', onFs);
    return () => {
      ro.disconnect();
      clearTimeout(fsTimer);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('fullscreenchange', onFs);
      document.removeEventListener('webkitfullscreenchange', onFs);
    };
  }, []);

  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || !targets.length) return;
    const f = computeFit(wrap, targets.length, Math.max(1, sources.length), zoom, compact);
    setFit((old) => (old && Object.keys(f).every((k) => old[k] === f[k]) ? old : f));
  });

  const tw = {
    mins, custom,
    setMins: (m) => { setCustom(null); setMins(m); load({ mins: m, custom: null }); },
    setCustom: (c) => { setCustom(c); load({ mins, custom: c }); },
  };
  const onMeshOnly = (e) => {
    const on = e.target.checked;
    setMeshOnly(on);
    try { localStorage.setItem('mesh-only', on ? '1' : '0'); } catch (err) { /* 隐私模式 */ }
  };
  const toggleFs = () => {
    const el = (rootRef.current && rootRef.current.closest('main')) || document.documentElement;
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    } else {
      (el.requestFullscreen || el.webkitRequestFullscreen).call(el);
    }
  };
  const openCell = (src, dst) => {
    if (window.innerWidth >= PANEL_MIN_WIDTH) { setSel({ src, dst }); return; }
    openChart(src, dst);
  };
  const openChart = (src, dst) => {
    const srcName = nodeName(cfg, src);
    const dstName = nodeName(cfg, dst);
    const apiurl = src === cfg.Addr
      ? '/api/ping.json?ip=' + dst
      : '/api/proxy.json?g=http://' + src + ':' + cfg.Port + '/api/ping.json?ip=' + dst;
    const dstMember = (cfg.Network || {})[dst];
    const hasRev = !!(dstMember && dstMember.Pingmesh && Array.isArray(dstMember.Ping) && dstMember.Ping.includes(src));
    const reverseUrl = hasRev
      ? (dst === cfg.Addr ? '/api/ping.json?ip=' + src : '/api/proxy.json?g=http://' + dst + ':' + cfg.Port + '/api/ping.json?ip=' + src)
      : '';
    const diagUrl = src === cfg.Addr
      ? '/api/alertdiag.json?target=' + encodeURIComponent(dst)
      : '/api/proxy.json?g=http://' + src + ':' + cfg.Port + '/api/alertdiag.json?target=' + encodeURIComponent(dst);
    setChart({
      title: `${srcName} → ${dstName} (${dst})`,
      apiurl,
      reverseUrl,
      reverseTitle: `${dstName} → ${srcName} (${src})`,
      diagUrl,
      start: custom ? custom.start : undefined,
      end: custom ? custom.end : undefined,
    });
  };

  // 基于当前窗口矩阵数据零延迟做全矩阵交叉故障点定位（始终在全量矩阵上计算，避免过滤影响交叉反证）
  const windowDiag = useMemo(() => {
    if (!rendered || allSources.length === 0) return null;
    const cells = [];
    for (const s of allSources) {
      const row = meshData[s.Addr];
      if (!row || row.error || !row.cells) continue;
      const monitored = ((cfg.Network || {})[s.Addr] || {}).Ping || [];
      for (const t of allTargets) {
        if (t === s.Addr || monitored.indexOf(t) < 0) continue;
        const c = row.cells[t];
        if (!c || c.points === 0) continue;
        const lvl = delayLevel(c.avgdelay, c.loss, c.baseline);
        cells.push({
          fromIP: s.Addr, fromName: s.Name, toIP: t, toName: nodeName(cfg, t),
          ok: lvl < 3, delay: c.avgdelay || 0, loss: c.loss || 0,
        });
      }
    }
    if (cells.length === 0) return null;
    return diagnoseMatrixCells(cells);
  }, [rendered, allSources, allTargets, meshData, cfg]);

  const onMetric = (v) => {
    setMetric(v);
    try { localStorage.setItem('mesh-metric', v); } catch (e) { /* 隐私模式 */ }
  };

  const events = useOpenEvents(dataTick);
  // 宽屏首次打开时直接展开排在最前的故障链路; 之后由用户控制
  const autoOpened = useRef(false);
  useEffect(() => {
    if (autoOpened.current || !windowDiag) return;
    autoOpened.current = true;
    const first = windowDiag.bad_cells > 0 && windowDiag.suspects[0];
    const cell = first && (first.cells || [])[0];
    if (!cell || window.innerWidth < PANEL_MIN_WIDTH) return;
    const [src, dst] = cell.split('|');
    setSel({ src, dst });
  }, [windowDiag]);

  // 过滤后真正渲染的行列（支持关键词筛选与「仅异常行列」）
  const { sources, targets } = useMemo(() => {
    let srcs = region ? allSources.filter((s) => regionOf(s.Name).id === region) : allSources;
    let tgts = allTargets;
    const kw = nodeFilter.trim().toLowerCase();
    if (kw) {
      srcs = srcs.filter((s) => (s.Name + ' ' + s.Addr + ' ' + (s.Group || '')).toLowerCase().includes(kw));
      tgts = tgts.filter((t) => {
        const m = (cfg.Network || {})[t] || {};
        return (nodeName(cfg, t) + ' ' + t + ' ' + (m.Group || '')).toLowerCase().includes(kw);
      });
      // 若只命中源或目标其中一侧，另一侧保留全部便于看完整出入向
      if (srcs.length === 0 && tgts.length > 0 && !region) srcs = allSources;
      if (tgts.length === 0 && srcs.length > 0) tgts = allTargets;
    }
    if (badRowsOnly && rendered) {
      const badS = new Set();
      const badT = new Set();
      for (const s of srcs) {
        const row = meshData[s.Addr];
        if (row && row.error) { badS.add(s.Addr); continue; }
        if (!row || !row.cells) continue;
        for (const t of tgts) {
          if (t === s.Addr) continue;
          const c = row.cells[t];
          if (c && c.points > 0 && delayLevel(c.avgdelay, c.loss, c.baseline) >= 3) {
            badS.add(s.Addr);
            badT.add(t);
          }
        }
      }
      srcs = srcs.filter((s) => badS.has(s.Addr));
      tgts = tgts.filter((t) => badT.has(t));
    }
    return { sources: srcs, targets: tgts };
  }, [allSources, allTargets, nodeFilter, region, badRowsOnly, rendered, meshData, cfg]);

  const activeDiag = diagMode === 'alert' ? alertDiag : windowDiag;
  const activeSuspect = activeDiag && activeDiag.suspects && focusIdx >= 0 && focusIdx < activeDiag.suspects.length
    ? activeDiag.suspects[focusIdx] : null;
  const focusCellSet = useMemo(() => new Set((activeSuspect && activeSuspect.cells) || []), [activeSuspect]);
  const isRowHighlighted = (addr) => {
    if (!activeSuspect) return false;
    if (activeSuspect.kind === 'node_both' || activeSuspect.kind === 'node_out') return activeSuspect.ip === addr;
    if (activeSuspect.kind === 'link_bi') return activeSuspect.ip === addr || activeSuspect.peer_ip === addr;
    if (activeSuspect.kind === 'link_uni') return activeSuspect.ip === addr;
    return false;
  };
  const isColHighlighted = (addr) => {
    if (!activeSuspect) return false;
    if (activeSuspect.kind === 'node_both' || activeSuspect.kind === 'node_in') return activeSuspect.ip === addr;
    if (activeSuspect.kind === 'link_bi') return activeSuspect.ip === addr || activeSuspect.peer_ip === addr;
    if (activeSuspect.kind === 'link_uni') return activeSuspect.peer_ip === addr;
    return false;
  };

  let failNodes = 0;
  const rows = sources.map((s) => {
    const row = meshData[s.Addr];
    if (row && row.error) failNodes++;
    const monitoredList = ((cfg.Network || {})[s.Addr] || {}).Ping || [];
    const rowHl = isRowHighlighted(s.Addr);
    const cells = targets.map((t) => {
      if (t === s.Addr) return <td key={t}><div className="mesh-cell self" title="自身" /></td>;
      const c = row && row.cells ? row.cells[t] : null;
      const colHl = isColHighlighted(t);
      const cellKey = `${s.Addr}|${t}`;
      const hitCell = focusCellSet.has(cellKey);
      const onAxis = rowHl || colHl;
      const focusCls = activeSuspect ? (hitCell ? ' hl' : (onAxis ? ' hl-axis' : ' dim')) : '';
      if (monitoredList.indexOf(t) < 0 || !row || row.error || !c || c.points === 0) {
        const err = !!(row && row.error);
        return <td key={t}><div className={'mesh-cell na' + (activeSuspect && !onAxis ? ' dim' : '')} title={err ? '节点不可达' : '无数据'}>{err ? '!' : ''}</div></td>;
      }
      const anom = delayLevel(c.avgdelay, c.loss, c.baseline) >= 3;
      const heat = cellHeat(c, metric);
      const cellLabel = `${s.Name} 到 ${nodeName(cfg, t)}，延迟 ${Math.round(c.avgdelay || 0)} 毫秒${c.loss ? `，丢包 ${c.loss}%` : ''}${anom ? '，异常' : ''}`;
      return (
        <td key={t}>
          <div className={'mesh-cell' + (cellFault(c) ? ' anom' : '') + (sel && sel.src === s.Addr && sel.dst === t ? ' sel' : '') + focusCls}
            style={{ background: heat.bg, color: heat.fg }}
            role="button" tabIndex={0} aria-label={cellLabel}
            title={cellTip(s.Name, nodeName(cfg, t), c)} onClick={() => openCell(s.Addr, t)}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openCell(s.Addr, t); } }}>
            {cellText(c, metric)}
          </div>
        </td>
      );
    });
    return (
      <tr key={s.Addr}>
        <th className={'row-h' + (rowHl ? ' hl-head' : '')}><span className="src-name">{s.Name}</span><span className="src-ip mono">{s.Addr}</span></th>
        {cells}
      </tr>
    );
  });
  const wrapStyle = fit ? {
    '--mesh-cell-w': `${fit.cellW}px`, '--mesh-cell-h': `${fit.cellH}px`, '--mesh-row': `${fit.rowW}px`, '--mesh-gap': `${fit.gap}px`,
    '--mesh-font': `${fit.font}px`, '--mesh-radius': `${fit.radius}px`, '--mesh-head': `${fit.headH}px`,
  } : undefined;
  const fsEl = isFs ? (document.fullscreenElement || document.webkitFullscreenElement) : undefined;
  const faults = (activeDiag && activeDiag.bad_cells > 0 && activeDiag.suspects) || [];
  const regions = REGIONS.filter((r) => allSources.some((s) => regionOf(s.Name).id === r.id));
  const filters = (nodeFilter ? 1 : 0) + (meshOnly ? 1 : 0);
  const openPop = (kind) => (e) => setPop({ el: e.currentTarget, kind });
  const field = 'h-[30px] rounded-[7px] border border-border bg-card px-2 text-[13px] font-medium shadow-card max-[900px]:h-9';

  return (
    <div ref={rootRef} className="flex h-full max-[900px]:block">
      {fsStyles}
      <section aria-label="延迟矩阵" className="flex min-w-0 flex-1 flex-col min-[901px]:min-h-0 min-[901px]:px-5 min-[901px]:pb-2.5 min-[901px]:pt-[18px]">
        <TopbarTime tw={tw} presets={PRESETS} />
        <div className="mb-3 flex flex-wrap items-center gap-2.5">
          <Segmented label="指标" value={metric} onChange={onMetric} options={METRICS} />
          <select aria-label="区域" title="按探测源所在区域筛选" value={region} onChange={(e) => setRegion(e.target.value)} className={field}>
            <option value="">全部区域</option>
            {regions.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
          </select>
          <Button aria-pressed={badRowsOnly} onClick={() => setBadRowsOnly((v) => !v)} title="只保留有异常的行和列" className={badRowsOnly ? 'border-danger-line bg-danger-soft text-danger hover:bg-danger-soft' : ''}>只看异常</Button>
          {faults.length > 0 && <Button onClick={openPop('fault')} className="text-danger"><Dot tone="bad" />{faults.length} 处故障</Button>}
          {activeSuspect && <Button variant="ghost" onClick={() => setFocusIdx(-1)}>取消高亮</Button>}
          <Button onClick={openPop('more')}><ListFilter />更多{filters > 0 && <Tag tone="ok">{filters}</Tag>}</Button>
          {loading && <Spinner />}
          {failNodes > 0 && <span className="text-xs text-danger">{failNodes} 个探测源无法访问</span>}
          <span className="ml-auto text-xs text-muted max-[1100px]:hidden">行是探测源，列是目标，{UNIT_HINT[metric]}</span>
        </div>

        <div className="flex min-h-0 flex-1 flex-col rounded-[10px] border border-border bg-card p-2 shadow-card">
          <MeshBox ref={wrapRef} className={cn('min-h-0 flex-1', zoom === 'compact' && 'mesh-zoom-compact', zoom === 'heat' && 'mesh-zoom-heat')} style={wrapStyle}>
            {sources.length === 0 || targets.length === 0 ? (
              <EmptyState>{allSources.length === 0 ? '没有启用探测的源节点，请到「系统配置 - 节点管理」开启' : badRowsOnly ? '当前时间范围内没有异常链路' : '没有匹配的节点'}</EmptyState>
            ) : (
              <table className="mesh-table">
                <tbody>
                  <tr>
                    <th className="row-h corner"><span className="sr-only">探测源和目标</span></th>
                    {targets.map((t) => (
                      <th key={t} className={'col-h' + (isColHighlighted(t) ? ' hl-head' : '')} title={nodeName(cfg, t) + ' · ' + t}>
                        <span className="col-name">{nodeName(cfg, t)}</span>
                        <span className="col-ip mono">{t}</span>
                      </th>
                    ))}
                  </tr>
                  {rows}
                </tbody>
              </table>
            )}
          </MeshBox>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-2.5 text-xs text-secondary">
          {LEGENDS[metric].map((t, i) => <Legend key={t} color={GREENS[i]}>{t}</Legend>)}
          <Legend color={WARN_BG}>延迟高出基线 10% 以上</Legend>
          <Legend color={BAD_BG}>丢包 5% 以上</Legend>
        </div>
      </section>

      {sel && !compact && (
        <LinkPanel cfg={cfg} meshData={meshData} src={sel.src} dst={sel.dst} mins={mins} custom={custom} tick={dataTick} events={events}
          onSwap={() => setSel({ src: sel.dst, dst: sel.src })} onClose={() => setSel(null)} onFull={() => openChart(sel.src, sel.dst)}
          onMtr={() => navigate(`/tools.html?type=mtr&from=${encodeURIComponent(sel.src)}&target=${encodeURIComponent(sel.dst)}`)}
          onMute={isAdmin ? () => navigate(`/alerts.html?mute=${encodeURIComponent(`${sel.src}|${sel.dst}`)}`) : null} />
      )}

      {/* 切换全屏会换挂载点, 用 key 重建, 否则关闭动画中断会残留一层透明遮罩 */}
      <Popover key={isFs ? 'fs' : 'page'} open={!!pop} anchorEl={pop && pop.el} onClose={() => setPop(null)} container={fsEl}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }} slotProps={{ paper: { sx: { mt: '6px', width: 'min(360px, calc(100vw - 24px))' } } }}>
        {pop && pop.kind === 'fault' && (
          <div className="p-1.5">
            {faults.map((s, i) => (
              <button key={`${s.kind}|${s.node}|${s.peer || ''}`} type="button" aria-pressed={i === focusIdx}
                onClick={() => {
                  const cell = (s.cells || [])[0];
                  setFocusIdx(i); setPop(null);
                  if (cell && window.innerWidth >= PANEL_MIN_WIDTH) { const [src, dst] = cell.split('|'); setSel({ src, dst }); }
                }}
                className={cn('block w-full rounded-[7px] px-3 py-2.5 text-left outline-none hover:bg-accent focus-visible:bg-accent', i === focusIdx && 'bg-danger-soft hover:bg-danger-soft')}>
                <span className="flex items-center gap-2"><b className="min-w-0 flex-1 truncate font-mono text-[13px] font-semibold">{s.kind.startsWith('node_') ? s.node : `${s.node} ${s.kind === 'link_bi' ? '↔' : '→'} ${s.peer}`}</b><Tag tone="bad">{s.kind_label}</Tag></span>
                <span className="mt-1 block text-xs leading-relaxed text-secondary">{s.evidence}</span>
                <span className="mt-0.5 block text-xs text-muted">置信度 {s.confidence}% · 覆盖 {s.covered} 条异常{s.max_loss > 0 ? ` · 最高丢包 ${Number(s.max_loss).toFixed(1)}%` : ''}</span>
              </button>
            ))}
            <p className="border-t border-line px-3 pb-1.5 pt-2 text-xs text-muted">点一条，在矩阵里高亮它影响的格子</p>
          </div>
        )}
        {pop && pop.kind === 'more' && (
          <div className="flex flex-col gap-3.5 p-4 text-[13px]">
            <label className="flex h-9 items-center gap-2 rounded-[7px] border border-border px-2.5 focus-within:ring-2 focus-within:ring-primary/40">
              <Search className="size-3.5 shrink-0 text-muted" />
              <input value={nodeFilter} onChange={(e) => setNodeFilter(e.target.value)} placeholder="筛选节点名、IP 或分组" className="min-w-0 flex-1 bg-transparent outline-none!" />
            </label>
            <Row label="格子大小"><Segmented label="格子大小" value={zoom} onChange={setZoom} options={ZOOMS} /></Row>
            <Row label="故障定位依据" tip="当前矩阵：按所选时间范围；报警规则：按报警阈值，和通知一致">
              <Segmented label="故障定位依据" value={diagMode} onChange={setDiagMode} options={[{ v: 'window', label: '当前矩阵' }, { v: 'alert', label: '报警规则' }]} />
            </Row>
            {diagMode === 'alert' && <Row label="报警规则结果"><Button disabled={alertDiagLoading} onClick={fetchAlertDiag}>{alertDiagLoading ? '计算中' : '重新计算'}</Button></Row>}
            <label className="flex cursor-pointer items-center justify-between" title="隐藏 DNS 等只被探测的目标">只看探测节点之间<input type="checkbox" className="size-4 accent-primary" checked={meshOnly} onChange={onMeshOnly} /></label>
            <label className="flex cursor-pointer items-center justify-between">每分钟自动刷新<input type="checkbox" className="size-4 accent-primary" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} /></label>
            <div className="flex gap-2 border-t border-line pt-3.5">
              <Button onClick={() => { setPop(null); load(queryRef.current, { refreshConfig: true, fresh: true }); }}>立即刷新</Button>
              <Button onClick={() => { setPop(null); toggleFs(); }}>{isFs ? '退出全屏' : '全屏'}</Button>
            </div>
          </div>
        )}
      </Popover>
      {isFs ? (
        <ThemeProvider theme={(outer) => withDialogContainer(outer, fsEl)}>
          <PingChartDialog chart={chart} onClose={() => setChart(null)} />
        </ThemeProvider>
      ) : <PingChartDialog chart={chart} onClose={() => setChart(null)} />}
    </div>
  );
}

const MeshBox = styled('div')(({ theme }) => theme.unstable_sx(meshSx));

function Row({ label, tip, children }) {
  return <div className="flex items-center justify-between gap-3" title={tip}><span>{label}</span>{children}</div>;
}

// 全屏时弹窗默认挂在 body 上会被遮住, 改挂到全屏元素内
function withDialogContainer(outer, container) {
  if (!container) return outer;
  const comps = outer.components || {};
  const dlg = comps.MuiDialog || {};
  return { ...outer, components: { ...comps, MuiDialog: { ...dlg, defaultProps: { ...dlg.defaultProps, container } } } };
}

function Legend({ color, children }) {
  return <span className="inline-flex items-center gap-1.5"><span className="size-3 rounded-[3px] shadow-[inset_0_0_0_1px_rgba(15,23,42,.06)]" style={{ background: color }} />{children}</span>;
}
