import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, Button, Checkbox, GlobalStyles, Switch, TextField, ThemeProvider, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import { keyframes } from '@mui/system';
import { Badge, EmptyState, Panel, Spinner, ToolbarBox, ToolbarLabel } from '../components/ui';
import PingChartDialog from '../components/PingChartDialog';
import HealthRadar from '../components/HealthRadar';
import { useToast } from '../components/Feedback';
import { delayLevel, delayRisePct, dlocal, fmtMs, fromInputTime, getJSON, meshQueryString, nodeName, proxyMeshUrl, runPool, sourceNodes } from '../api';
import { diagnoseMatrixCells } from '../matrixDiagnose';
import { buildRadarModel } from '../radar';
import { mono, palette, shadowLg } from '../theme';

const cellPulse = keyframes`0%,100%{box-shadow:0 0 0 0 rgba(244,63,94,.55)}50%{box-shadow:0 0 0 4px rgba(244,63,94,0)}`;

const MOBILE = '@media (max-width:900px)';
const WINDOWS = [
  { v: '15', label: '15分钟' }, { v: '60', label: '1小时' }, { v: '360', label: '6小时' },
  { v: '1440', label: '1天' }, { v: '10080', label: '7天' }, { v: 'custom', label: '自定义' },
];
const ZOOMS = [
  { v: 'std', label: '标准', title: '较大格子，显示节点 IP' },
  { v: 'compact', label: '紧凑', title: '较小格子，隐藏 IP' },
  { v: 'heat', label: '色块', title: '最密色块，仍显示延迟/丢包率' },
];
const LEGEND = [
  ['#10b981', '正常'],
  ['#fbbf24', '延迟升高≥10% / 丢包率≥5%'],
  ['#fb923c', '延迟升高≥20% / 丢包率≥20%'],
  ['#f43f5e', '延迟升高≥30% / 丢包率≥50%'],
  ['#eef2f7', '无数据'],
];
const SELF_LEGEND = { background: 'repeating-linear-gradient(-45deg,#f8fafc,#f8fafc 2px,#e2e8f0 2px,#e2e8f0 4px)', border: `1px solid ${palette.border}` };

function readZoom() {
  let z = 'std';
  try { z = localStorage.getItem('mesh-zoom') || 'std'; } catch (e) { /* 隐私模式 */ }
  return z === 'heat' || z === 'compact' || z === 'std' ? z : 'std';
}
function readMeshOnly() {
  try { return localStorage.getItem('mesh-only') === '1'; } catch (e) { return false; }
}

function buildTopo(cfg, meshOnly) {
  const sources = sourceNodes(cfg);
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

function computeFit(wrap, n, zoom) {
  // 宽高独立适配: 横向尽量铺满消掉留白, 纵向按可视高度收缩一屏看完。
  const phone = wrap.clientWidth < 600;
  const rowW = phone ? (zoom === 'std' ? 88 : 72) : (zoom === 'std' ? 128 : (zoom === 'compact' ? 100 : 96));
  const gap = zoom === 'heat' ? 2 : (zoom === 'compact' ? 3 : 4);
  const availW = Math.max(200, wrap.clientWidth - rowW - 8);
  const rect = wrap.getBoundingClientRect();
  const bottomPad = (document.fullscreenElement || document.webkitFullscreenElement) ? 48 : 64;
  const availH = Math.max(200, Math.floor(window.innerHeight - rect.top - bottomPad));
  let minW; let maxW; let minH; let maxH;
  if (zoom === 'heat') {
    minW = 28; maxW = 96; minH = 26; maxH = 88;
  } else if (zoom === 'compact') {
    minW = 44; maxW = 110; minH = 40; maxH = 100;
  } else {
    minW = 56; maxW = 140; minH = 52; maxH = 128;
  }
  const rawW = Math.floor((availW - gap * (n + 1)) / n);
  const cellW = Math.max(minW, Math.min(maxW, rawW > 0 ? rawW : minW));
  // 列头高度随格宽浮动 (色块竖排节点名)
  const headH = zoom === 'heat'
    ? Math.max(56, Math.min(92, cellW + 18))
    : (zoom === 'compact' ? 34 : 42);
  const rawH = Math.floor((availH - headH - gap * (n + 1)) / n);
  const cellH = Math.max(minH, Math.min(maxH, rawH > 0 ? rawH : minH));
  // 兼容旧逻辑: cell 取较小边, 供 CellBody 判断字号/单行
  const cell = Math.min(cellW, cellH);
  let font;
  if (zoom === 'heat') font = cell >= 48 ? 11 : (cell >= 36 ? 10 : 9);
  else if (zoom === 'compact') font = cell >= 64 ? 12 : 10.5;
  else font = cell >= 96 ? 13 : (cell >= 72 ? 12 : 11);
  const radius = zoom === 'heat' ? '4px' : (zoom === 'compact' ? '5px' : '7px');
  const tableW = rowW + cellW * n + gap * (n + 1);
  const center = tableW <= wrap.clientWidth - 4;
  return { cell, cellW, cellH, rowW, gap, font, radius, n, zoom, headH, center };
}

function lossText(c) {
  let l = (Math.round(c.loss * 10) / 10) + '%';
  if (l.indexOf('.') < 0 && String(c.loss).indexOf('.') >= 0) l = c.loss.toFixed(1) + '%';
  return l;
}

function CellBody({ c, cellPx }) {
  if (c.loss >= 99.5) return <span className="v-d">✕</span>;
  const d = fmtMs(c.avgdelay);
  const l = lossText(c);
  // 小格子用单行, 否则两行: 延迟 / 丢包
  if (cellPx < 40) return <><span className="v-d">{d}</span><span className="v-l">/{l}</span></>;
  return <><span className="v-d">{d}</span><span className="v-l">{l}</span></>;
}

function cellTip(srcName, dstName, c) {
  const rise = delayRisePct(c.avgdelay, c.baseline);
  const riseTxt = rise == null ? '' : ('\n相对基线 ' + (rise >= 0 ? '+' : '') + rise.toFixed(0) + '% (基线 ' + fmtMs(c.baseline) + 'ms)');
  return srcName + ' → ' + dstName
    + '\n延迟 ' + fmtMs(c.avgdelay) + 'ms · 丢包率 ' + c.loss.toFixed(1) + '%'
    + '\n最大 ' + fmtMs(c.maxdelay) + 'ms · 抖动 ' + fmtMs(c.jitter || 0) + 'ms · 采样 ' + c.points + ' 次'
    + riseTxt + '\n' + c.lastcheck;
}

const fsStyles = (
  <GlobalStyles styles={{
    'main:fullscreen': { background: palette.bg, overflowY: 'auto', padding: '28px 36px' },
    'main:fullscreen .mesh-stats .ms b': { fontSize: 22 },
    'main:fullscreen .mesh-stats .ms': { fontSize: 13, minWidth: 120 },
  }} />
);

const statsSx = {
  display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'stretch',
  '& .ms': {
    display: 'flex', flexDirection: 'column', justifyContent: 'center', minWidth: 108, p: '10px 14px',
    bgcolor: palette.bg, border: `1px solid ${palette.border}`, borderRadius: '10px', fontSize: 12, color: palette.text3,
  },
  '& .ms b': { fontSize: 18, color: palette.text, m: '0 0 2px', fontVariantNumeric: 'tabular-nums', letterSpacing: '-.02em', lineHeight: 1.15 },
  '& .ms.ok b': { color: palette.green },
  '& .ms.bad b': { color: palette.red },
  '& .ms.accent b': { color: palette.primary },
  [MOBILE]: { gap: '14px', '& .ms': { minWidth: 96, p: '8px 12px' }, '& .ms b': { fontSize: 16 } },
};

const noHover = { transform: 'none', boxShadow: 'none', filter: 'none' };
const meshSx = {
  '--mesh-cell-w': '96px', '--mesh-cell-h': '96px', '--mesh-row': '132px', '--mesh-gap': '4px', '--mesh-font': '12.5px', '--mesh-radius': '7px', '--mesh-head': '42px',
  overflowX: 'auto', overflowY: 'visible', WebkitOverflowScrolling: 'touch', p: '2px 2px 8px', m: 0,
  '&::-webkit-scrollbar': { height: 8 },
  '&::-webkit-scrollbar-thumb': { background: '#cbd5e1', borderRadius: 999 },
  // 宽屏放得下时水平居中; 需滚动时由 .mesh-fit-left 贴左, 避免 sticky 行头被裁
  '&.mesh-fit-center': { textAlign: 'center' },
  '& .mesh-table': { borderCollapse: 'separate', borderSpacing: 'var(--mesh-gap)', tableLayout: 'fixed', width: 'max-content', textAlign: 'left' },
  '&.mesh-fit-center .mesh-table': { display: 'inline-table' },
  // 表头内边距计入列宽, 否则每列比数据格宽 8px, 多节点时整表溢出右侧
  '& .mesh-table th': { fontSize: 11.5, color: palette.text2, fontWeight: 600, p: '4px', whiteSpace: 'nowrap', boxSizing: 'border-box' },
  '& .mesh-table th.col-h': {
    textAlign: 'center', width: 'var(--mesh-cell-w)', minWidth: 'var(--mesh-cell-w)', maxWidth: 'var(--mesh-cell-w)',
    height: 'var(--mesh-head)', overflow: 'hidden', textOverflow: 'ellipsis', verticalAlign: 'bottom',
  },
  '& .mesh-table th.col-h .col-name': { display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 11.5, fontWeight: 700, color: palette.text },
  '& .mesh-table th.col-h .col-ip': { display: 'block', fontWeight: 400, fontSize: 10, color: palette.text3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  '& .mesh-table th.row-h': { textAlign: 'right', pr: '12px', width: 'var(--mesh-row)', minWidth: 'var(--mesh-row)', maxWidth: 'var(--mesh-row)', height: 'var(--mesh-cell-h)' },
  // 横向滚动时源节点列固定在左侧
  '& .mesh-table th.row-h, & .mesh-table th.corner': { position: 'sticky', left: 0, zIndex: 3, background: '#fff' },
  '& .mesh-table th.row-h .src-name': { fontWeight: 700, fontSize: 12, display: 'block', color: palette.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  '& .mesh-table th.row-h .src-ip': { display: 'block', fontWeight: 400, fontSize: 10, color: palette.text3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  '& .mesh-table th.corner': { textAlign: 'right', pr: '12px', color: palette.text3, fontSize: 11, fontWeight: 600, letterSpacing: '.02em', height: 'var(--mesh-head)' },
  '& .mesh-table td': { width: 'var(--mesh-cell-w)', minWidth: 'var(--mesh-cell-w)', maxWidth: 'var(--mesh-cell-w)', p: 0 },
  '& .mono': { fontFamily: mono },
  '& .mesh-cell': {
    width: '100%', height: 'var(--mesh-cell-h)', borderRadius: 'var(--mesh-radius)', textAlign: 'center',
    fontSize: 'var(--mesh-font)', fontWeight: 700, cursor: 'pointer', color: '#fff',
    transition: 'transform .1s ease, box-shadow .1s ease, filter .1s ease', position: 'relative',
    fontVariantNumeric: 'tabular-nums', boxSizing: 'border-box', overflow: 'hidden',
    display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
    gap: '1px', lineHeight: 1.1, p: '2px 1px',
  },
  '& .mesh-cell .v-d': { fontWeight: 800, letterSpacing: '-.02em' },
  '& .mesh-cell .v-l': { fontWeight: 600, opacity: 0.92, fontSize: '.78em' },
  '& .mesh-cell:hover': { transform: 'scale(1.08)', boxShadow: shadowLg, zIndex: 5, filter: 'brightness(1.05)' },
  '& .mesh-cell.na': { background: '#eef2f7', color: palette.text3, cursor: 'default', fontWeight: 500 },
  '& .mesh-cell.na:hover': noHover,
  '& .mesh-cell.self': {
    background: 'repeating-linear-gradient(-45deg, #f8fafc, #f8fafc 3px, #e2e8f0 3px, #e2e8f0 6px)',
    border: `1px solid ${palette.border}`, cursor: 'default', color: 'transparent', fontSize: 0,
  },
  '& .mesh-cell.self:hover': noHover,
  '& .mesh-l0, & .mesh-l1': { background: '#10b981' },
  '& .mesh-l2': { background: '#fbbf24', color: '#78350f' },
  '& .mesh-l3': { background: '#fb923c', color: '#7c2d12' },
  // 严重格(≥30% 升高 / ≥50% 丢包)持续脉冲辉光, 一眼抓住最痛的点
  '& .mesh-l4': { background: '#f43f5e', animation: `${cellPulse} 1.8s ease-in-out infinite` },
  // 矩阵故障点聚焦高亮
  '& .mesh-cell.dim': { opacity: 0.22, filter: 'grayscale(0.35)' },
  '& .mesh-cell.hl': { boxShadow: '0 0 0 2px #fff, 0 0 0 4px #ef4444', zIndex: 4 },
  '& .mesh-cell.hl-axis': { boxShadow: 'inset 0 0 0 1.5px rgba(255,255,255,.75)' },
  '& .mesh-table th.hl-head': { background: '#fef2f2 !important', borderRadius: '6px' },
  '& .mesh-table th.hl-head .col-name, & .mesh-table th.hl-head .src-name': { color: '#b91c1c' },
  '&.mesh-zoom-compact': { '--mesh-gap': '3px', '--mesh-font': '11px', '--mesh-radius': '5px', '--mesh-row': '108px' },
  '&.mesh-zoom-compact .mesh-table th.col-h .col-ip, &.mesh-zoom-compact .mesh-table th.row-h .src-ip': { display: 'none' },
  '&.mesh-zoom-compact .mesh-table th.col-h .col-name': { fontSize: 10.5 },
  '&.mesh-zoom-compact .mesh-table th.row-h .src-name': { fontSize: 11 },
  '&.mesh-zoom-heat': { '--mesh-gap': '2px', '--mesh-font': '9.5px', '--mesh-radius': '4px', '--mesh-row': '104px' },
  '&.mesh-zoom-heat .mesh-table th.col-h': { height: 'var(--mesh-head)', verticalAlign: 'bottom', pb: '6px' },
  '&.mesh-zoom-heat .mesh-table th.col-h .col-name': {
    writingMode: 'vertical-rl', transform: 'rotate(180deg)', maxHeight: 'calc(var(--mesh-head) - 8px)', m: '0 auto', fontSize: 10, fontWeight: 600,
    letterSpacing: '.02em', whiteSpace: 'nowrap',
  },
  '&.mesh-zoom-heat .mesh-table th.col-h .col-ip, &.mesh-zoom-heat .mesh-table th.row-h .src-ip': { display: 'none' },
  '&.mesh-zoom-heat .mesh-table th.row-h .src-name': { fontSize: 11 },
  '&.mesh-zoom-heat .mesh-cell': { cursor: 'pointer', gap: 0 },
  '&.mesh-zoom-heat .mesh-cell .v-l': { fontSize: '.72em' },
  '&.mesh-zoom-heat .mesh-cell:hover': { transform: 'scale(1.28)' },
  '&.mesh-zoom-heat .mesh-cell.na:hover, &.mesh-zoom-heat .mesh-cell.self:hover': noHover,
  '&.mesh-zoom-heat .mesh-cell.self': { fontSize: 0 },
  // 手机: 行头只留节点名(放在最后, 覆盖前面各档位的规则)
  '@media (max-width:600px)': {
    '& .mesh-table th.row-h': { pr: '6px' },
    '& .mesh-table th.row-h .src-name': { fontSize: 11 },
    '& .mesh-table th.row-h .src-ip': { display: 'none' },
  },
};

const switchSx = {
  width: 38, height: 22, p: 0, overflow: 'visible',
  '& .MuiSwitch-switchBase': {
    p: '2px', color: '#fff',
    '&.Mui-checked': { transform: 'translateX(16px)', color: '#fff', '& + .MuiSwitch-track': { bgcolor: palette.primary, opacity: 1 } },
    '&:hover': { bgcolor: 'transparent' },
  },
  '& .MuiSwitch-thumb': { width: 18, height: 18, boxShadow: '0 1px 3px rgba(0,0,0,.25)' },
  '& .MuiSwitch-track': { borderRadius: 999, bgcolor: '#cbd5e1', opacity: 1 },
};
const btnSx = { py: '5px', lineHeight: 1.25, minWidth: 0 };
const segSx = { '& .MuiToggleButton-root': { py: '6px', lineHeight: 1.25 }, [MOBILE]: { maxWidth: '100%', overflowX: 'auto', flexWrap: 'nowrap' } };
const inputSx = { width: 185, '& .MuiOutlinedInput-input': { p: '6px 8px', fontSize: 13.5 } };

export default function Pingmesh({ config }) {
  const toast = useToast();
  const [cfg, setCfg] = useState(config);
  const [seg, setSeg] = useState('15');
  const [mins, setMins] = useState(15);
  const [custom, setCustom] = useState(null);
  const [cr, setCr] = useState({ start: '', end: '' });
  const [zoom, setZoom] = useState(readZoom);
  const [meshOnly, setMeshOnly] = useState(readMeshOnly);
  const [meshData, setMeshData] = useState({});
  const [rendered, setRendered] = useState(false);
  const [loading, setLoading] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [isFs, setIsFs] = useState(false);
  const [chart, setChart] = useState(null);
  const [fit, setFit] = useState(null);
  const [, setResizeTick] = useState(0);
  const [diagMode, setDiagMode] = useState('window'); // 'window' | 'alert'
  const [alertDiag, setAlertDiag] = useState(null);
  const [alertDiagLoading, setAlertDiagLoading] = useState(false);
  const [focusIdx, setFocusIdx] = useState(-1);
  const [badRowsOnly, setBadRowsOnly] = useState(false);
  const [nodeFilter, setNodeFilter] = useState('');
  const [showRadar, setShowRadar] = useState(() => {
    try { return localStorage.getItem('mesh-radar') !== '0'; } catch (e) { return true; }
  });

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

  // 支持从「报警记录」带 ?start=...&end=... 跳转到对应历史故障矩阵回溯
  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);
    const qsStart = sp.get('start');
    const qsEnd = sp.get('end');
    const qsFocus = sp.get('node');
    if (qsFocus) setNodeFilter(qsFocus);
    if (qsStart && qsEnd) {
      const s = qsStart.substring(0, 16);
      const e = qsEnd.substring(0, 16);
      setSeg('custom');
      setCr({ start: s.replace(' ', 'T'), end: e.replace(' ', 'T') });
      setCustom({ start: s, end: e });
      load({ mins: 15, custom: { start: s, end: e } });
    } else {
      load();
    }
    return () => { if (loadCtrl.current) loadCtrl.current.abort(); };
  }, [load]);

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
    try { localStorage.setItem('mesh-zoom', zoom); } catch (e) { /* 隐私模式 */ }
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
      clearTimeout(fsTimer);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('fullscreenchange', onFs);
      document.removeEventListener('webkitfullscreenchange', onFs);
    };
  }, []);

  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || !targets.length) return;
    const f = computeFit(wrap, targets.length, zoom);
    setFit((old) => (old && old.cell === f.cell && old.cellW === f.cellW && old.cellH === f.cellH
      && old.font === f.font && old.zoom === f.zoom && old.n === f.n && old.rowW === f.rowW
      && old.headH === f.headH && old.center === f.center ? old : f));
  });

  const onSeg = (_, v) => {
    if (v == null) return;
    setSeg(v);
    if (v === 'custom') {
      if (!cr.start) setCr({ start: dlocal(new Date(Date.now() - 6 * 3600 * 1000)), end: dlocal(new Date()) });
      return;
    }
    const m = parseInt(v, 10);
    setCustom(null);
    setMins(m);
    load({ mins: m, custom: null });
  };
  const applyCustom = () => {
    const s = cr.start; const e = cr.end;
    if (!s || !e || s >= e) { toast('请选择正确的起止时间', 'err'); return; }
    const c = { start: fromInputTime(s), end: fromInputTime(e) };
    setCustom(c);
    load({ mins, custom: c });
  };
  const onZoom = (_, v) => {
    if (v == null) return;
    setZoom(v);
    setRendered(true);
  };
  const onMeshOnly = (e) => {
    const on = e.target.checked;
    setMeshOnly(on);
    try { localStorage.setItem('mesh-only', on ? '1' : '0'); } catch (err) { /* 隐私模式 */ }
    setRendered(true);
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

  // 声呐雷达模型: 全网探测源血条 + 异常脉络（始终基于全量数据, 不受筛选影响）
  const radar = useMemo(
    () => (rendered && allSources.length > 0 ? buildRadarModel(cfg, meshData, allSources) : null),
    [rendered, allSources, meshData, cfg],
  );

  const toggleRadar = () => setShowRadar((v) => {
    const next = !v;
    try { localStorage.setItem('mesh-radar', next ? '1' : '0'); } catch (e) { /* 隐私模式 */ }
    return next;
  });
  const pickRadar = (addr) => {
    setNodeFilter((cur) => (cur === addr ? '' : addr));
    setBadRowsOnly(false);
  };

  // 过滤后真正渲染的行列（支持关键词筛选与「仅异常行列」）
  const { sources, targets } = useMemo(() => {
    let srcs = allSources;
    let tgts = allTargets;
    const kw = nodeFilter.trim().toLowerCase();
    if (kw) {
      srcs = srcs.filter((s) => (s.Name + ' ' + s.Addr + ' ' + (s.Group || '')).toLowerCase().includes(kw));
      tgts = tgts.filter((t) => {
        const m = (cfg.Network || {})[t] || {};
        return (nodeName(cfg, t) + ' ' + t + ' ' + (m.Group || '')).toLowerCase().includes(kw);
      });
      // 若只命中源或目标其中一侧，另一侧保留全部便于看完整出入向
      if (srcs.length === 0 && tgts.length > 0) srcs = allSources;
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
  }, [allSources, allTargets, nodeFilter, badRowsOnly, rendered, meshData, cfg]);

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

  const cellPx = fit ? fit.cell : 96;
  let stTotal = 0; let stOk = 0; let stBad = 0; let stSum = 0; let stCnt = 0; let stFailNodes = 0;
  const rows = sources.map((s) => {
    const row = meshData[s.Addr];
    if (row && row.error) stFailNodes++;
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
      const lvl = delayLevel(c.avgdelay, c.loss, c.baseline);
      stTotal++; stSum += c.avgdelay; stCnt++;
      if (lvl >= 3) stBad++; else stOk++;
      return (
        <td key={t}>
          <div className={'mesh-cell mesh-l' + lvl + focusCls} title={cellTip(s.Name, nodeName(cfg, t), c)} onClick={() => openCell(s.Addr, t)}>
            <CellBody c={c} cellPx={cellPx} />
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
  const stats = rendered && sources.length > 0
    ? { nodes: sources.length, links: stTotal, ok: stOk, bad: stBad, avg: stCnt > 0 ? fmtMs(stSum / stCnt) + ' ms' : '-' }
    : { nodes: '-', links: '-', ok: '-', bad: '-', avg: '-' };

  const wrapStyle = fit ? {
    '--mesh-cell-w': fit.cellW + 'px', '--mesh-cell-h': fit.cellH + 'px',
    '--mesh-row': fit.rowW + 'px', '--mesh-gap': fit.gap + 'px',
    '--mesh-font': fit.font + 'px', '--mesh-radius': fit.radius, '--mesh-head': fit.headH + 'px',
  } : undefined;
  const fitHint = fit && targets.length
    ? targets.length + ' 列 · ' + fit.cellW + '×' + fit.cellH + 'px' + (meshOnly ? ' · 仅 Mesh' : '')
    : '';
  const zoomCls = [
    zoom === 'compact' ? 'mesh-zoom-compact' : (zoom === 'heat' ? 'mesh-zoom-heat' : ''),
    fit && fit.center ? 'mesh-fit-center' : 'mesh-fit-left',
  ].filter(Boolean).join(' ');

  return (
    <Box ref={rootRef}>
      {fsStyles}
      <Panel sx={{ mb: 2 }} bodySx={{ p: '14px 16px' }}>
        <Box className="mesh-stats" sx={statsSx}>
          <div className="ms"><b>{stats.nodes}</b>探测节点</div>
          <div className="ms"><b>{stats.links}</b>监测链路</div>
          <div className="ms ok"><b>{stats.ok}</b>正常</div>
          <div className="ms bad"><b>{stats.bad}</b>异常</div>
          <div className="ms accent"><b>{stats.avg}</b>全网平均延迟</div>
          {stFailNodes > 0 && <div className="ms bad"><b>{stFailNodes}</b>不可达源</div>}
          <Box sx={{ flex: 1 }} />
          <Box component="span" sx={{ alignSelf: 'center' }}>{loading && <Spinner />}</Box>
        </Box>
      </Panel>

      {radar && (
        <Box sx={{
          mb: 2, borderRadius: '16px', overflow: 'hidden',
          background: 'radial-gradient(130% 130% at 50% 0%, #0f1b38 0%, #0a1222 60%, #070d1c 100%)',
          border: '1px solid #16233f', boxShadow: '0 14px 40px rgba(7,13,28,.35)',
        }}>
          <Box sx={{
            display: 'flex', alignItems: 'center', gap: 1.25, px: 2.25, py: 1.5, flexWrap: 'wrap',
            borderBottom: showRadar ? '1px solid #16233f' : 'none',
          }}>
            <Box component="span" sx={{ fontSize: 14.5, fontWeight: 700, color: '#e2e8f0', display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
              <Box component="span" sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: radar.stats.bad + radar.stats.offline > 0 ? '#f43f5e' : '#34d399', boxShadow: `0 0 8px ${radar.stats.bad + radar.stats.offline > 0 ? '#f43f5e' : '#34d399'}` }} />
              全网态势声呐
            </Box>
            <Box component="span" sx={{ fontSize: 12, color: '#93a3c4' }}>
              {radar.stats.bad + radar.stats.offline > 0
                ? `扫描到 ${radar.stats.bad + radar.stats.offline} 处异常 · 越靠近核心越危险 · 点击血条在矩阵中定位`
                : `${radar.stats.nodes} 探针 · ${radar.stats.links} 链路全部健康`}
            </Box>
            <Box sx={{ flex: 1 }} />
            <Button size="small" variant="text" onClick={toggleRadar}
              sx={{ color: '#93a3c4', fontSize: 12, minWidth: 0, '&:hover': { color: '#e2e8f0', bgcolor: 'rgba(255,255,255,.06)' } }}>
              {showRadar ? '收起 ▴' : '展开 ▾'}
            </Button>
          </Box>
          {showRadar && (
            <Box sx={{ p: '10px 16px 18px' }}>
              <HealthRadar cfg={cfg} blips={radar.blips} arcs={radar.arcs} stats={radar.stats}
                onPick={pickRadar} activeAddr={nodeFilter} height={360} />
              <Box sx={{ display: 'flex', justifyContent: 'center', flexWrap: 'wrap', gap: '8px 18px', mt: 1, fontSize: 11.5, color: '#93a3c4' }}>
                {[['#22d3ee', '正常'], ['#fbbf24', '轻度'], ['#fb923c', '中度'], ['#f43f5e', '严重 / 离线']].map(([c, t]) => (
                  <Box key={t} component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <Box component="span" sx={{ width: 9, height: 9, borderRadius: '50%', bgcolor: c, boxShadow: `0 0 6px ${c}` }} />
                    {t}
                  </Box>
                ))}
              </Box>
            </Box>
          )}
        </Box>
      )}

      <Panel
        title="Pingmesh"
        sub="行 = 探测源，列 = 目标 · 色块内为延迟 / 丢包率 · 点击查看历史"
        actions={(
          <>
            <Box component="label" sx={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: 12.5, color: palette.text2, cursor: 'pointer' }}>
              <Switch checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} disableRipple sx={switchSx} />
              自动刷新
            </Box>
            <Button size="small" variant="outlined" sx={btnSx} onClick={() => load(queryRef.current, { refreshConfig: true, fresh: true })}>刷新</Button>
            <Button size="small" variant="outlined" sx={btnSx} title="投屏到监控大屏, ESC 退出" onClick={toggleFs}>
              {isFs ? '✖ 退出全屏' : '⛶ 全屏'}
            </Button>
          </>
        )}
      >
        <ToolbarBox sx={{ gap: '10px 14px', [MOBILE]: { p: '10px 12px', gap: '10px' }, '& .tb-label': { [MOBILE]: { display: 'none' } } }}>
          <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', minWidth: 0 }}>
            <span className="tb-label"><ToolbarLabel>时间</ToolbarLabel></span>
            <ToggleButtonGroup exclusive size="small" value={seg} onChange={onSeg} sx={segSx}>
              {WINDOWS.map((w) => <ToggleButton key={w.v} value={w.v}>{w.label}</ToggleButton>)}
            </ToggleButtonGroup>
            {seg === 'custom' && (
              <Box sx={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <TextField size="small" type="datetime-local" value={cr.start} sx={inputSx}
                  onChange={(e) => setCr((x) => ({ ...x, start: e.target.value }))} />
                <Typography component="span" sx={{ color: palette.text3 }}>~</Typography>
                <TextField size="small" type="datetime-local" value={cr.end} sx={inputSx}
                  onChange={(e) => setCr((x) => ({ ...x, end: e.target.value }))} />
                <Button size="small" variant="contained" sx={btnSx} onClick={applyCustom}>应用</Button>
              </Box>
            )}
          </Box>
          <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', minWidth: 0 }}>
            <span className="tb-label"><ToolbarLabel>密度</ToolbarLabel></span>
            <ToggleButtonGroup exclusive size="small" value={zoom} onChange={onZoom} sx={segSx}>
              {ZOOMS.map((z) => <ToggleButton key={z.v} value={z.v} title={z.title}>{z.label}</ToggleButton>)}
            </ToggleButtonGroup>
          </Box>
          <Box component="label" title="隐藏 DNS 等纯被测目标，只看探测节点之间的 Mesh" sx={{
            display: 'inline-flex', alignItems: 'center', gap: '7px', fontSize: 12.5, fontWeight: 600, color: palette.text2,
            cursor: 'pointer', userSelect: 'none', p: '5px 10px', borderRadius: 2, border: `1px solid ${palette.border}`, bgcolor: '#fff',
            '&:hover': { borderColor: '#c7d2fe', color: palette.primary },
          }}>
            <Checkbox checked={meshOnly} onChange={onMeshOnly} disableRipple size="small"
              sx={{ p: 0, color: '#767676', '&.Mui-checked': { color: palette.primary }, '& svg': { fontSize: 18 } }} />
            <span>仅节点 Mesh</span>
          </Box>
          <Box component="label" title="仅显示存在异常格的源行与目标列，大矩阵排障更聚焦" sx={{
            display: 'inline-flex', alignItems: 'center', gap: '7px', fontSize: 12.5, fontWeight: 600,
            color: badRowsOnly ? '#b91c1c' : palette.text2,
            cursor: 'pointer', userSelect: 'none', p: '5px 10px', borderRadius: 2,
            border: `1px solid ${badRowsOnly ? '#fca5a5' : palette.border}`,
            bgcolor: badRowsOnly ? '#fef2f2' : '#fff',
            '&:hover': { borderColor: '#fca5a5', color: '#b91c1c' },
          }}>
            <Checkbox checked={badRowsOnly} onChange={(e) => setBadRowsOnly(e.target.checked)} disableRipple size="small"
              sx={{ p: 0, color: '#767676', '&.Mui-checked': { color: '#ef4444' }, '& svg': { fontSize: 18 } }} />
            <span>仅异常行列</span>
          </Box>
          <TextField size="small" placeholder="筛选节点名/IP/分组" value={nodeFilter}
            onChange={(e) => setNodeFilter(e.target.value)}
            sx={{ width: 156, '& .MuiOutlinedInput-input': { py: '5.5px', px: '9px', fontSize: 12.5 } }} />
          <Box sx={{ flex: '1 1 12px' }} />
          <Typography component="span" sx={{ color: palette.text3, fontSize: 11.5 }}>{fitHint}</Typography>
        </ToolbarBox>

        <MatrixDiagnosisBar
          diag={activeDiag}
          mode={diagMode}
          onMode={setDiagMode}
          loading={diagMode === 'alert' && alertDiagLoading}
          onRefreshAlert={fetchAlertDiag}
          focusIdx={focusIdx}
          onFocus={(i) => setFocusIdx((cur) => (cur === i ? -1 : i))}
        />

        <Box ref={wrapRef} className={zoomCls} sx={meshSx} style={wrapStyle}>
          {sources.length === 0 ? (
            <table className="mesh-table"><tbody><tr><td>
              <EmptyState>没有启用探测的源节点，请到「系统配置 - 节点管理」开启</EmptyState>
            </td></tr></tbody></table>
          ) : (
            <table className="mesh-table">
              <tbody>
                <tr>
                  <th className="row-h corner">源 \ 目标</th>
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
        </Box>

        <Box sx={{
          display: 'flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap', fontSize: 12, color: palette.text2,
          pt: '4px', borderTop: '1px solid #f1f5f9', mt: '14px', [MOBILE]: { gap: '10px' },
        }}>
          {LEGEND.map(([c, t]) => <Legend key={t} sq={{ background: c }}>{t}</Legend>)}
          <Legend sq={SELF_LEGEND}>自身</Legend>
        </Box>
      </Panel>
      {isFs ? (
        <ThemeProvider theme={(outer) => withDialogContainer(outer, document.fullscreenElement || document.webkitFullscreenElement)}>
          <PingChartDialog chart={chart} onClose={() => setChart(null)} />
        </ThemeProvider>
      ) : <PingChartDialog chart={chart} onClose={() => setChart(null)} />}
    </Box>
  );
}

// 全屏时弹窗默认挂在 body 上会被遮住, 改挂到全屏元素内
function withDialogContainer(outer, container) {
  if (!container) return outer;
  const comps = outer.components || {};
  const dlg = comps.MuiDialog || {};
  return { ...outer, components: { ...comps, MuiDialog: { ...dlg, defaultProps: { ...dlg.defaultProps, container } } } };
}

function Legend({ sq, children }) {
  return (
    <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
      <Box component="span" sx={{ width: 12, height: 12, borderRadius: '3px', display: 'inline-block', flex: 'none', boxShadow: 'inset 0 0 0 1px rgba(15,23,42,.06)', ...sq }} />
      {children}
    </Box>
  );
}

const SUSPECT_TONE = {
  node_both: 'red',
  node_out: 'orange',
  node_in: 'orange',
  link_bi: 'red',
  link_uni: 'yellow',
};

function MatrixDiagnosisBar({ diag, mode, onMode, loading, onRefreshAlert, focusIdx, onFocus }) {
  const suspects = (diag && diag.suspects) || [];
  const hasBad = diag && diag.bad_cells > 0 && suspects.length > 0;

  return (
    <Box sx={{
      mb: 1.5, px: 1.75, py: hasBad ? 1.5 : 1, borderRadius: '10px',
      border: `1px solid ${hasBad ? '#fecaca' : '#d1fae5'}`,
      bgcolor: hasBad ? '#fff5f5' : '#ecfdf5',
      transition: 'all .15s',
    }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25, flexWrap: 'wrap' }}>
        <Badge tone={hasBad ? 'red' : 'green'} dot>矩阵定位</Badge>
        <Typography sx={{ fontSize: 13, fontWeight: 700, color: hasBad ? '#991b1b' : '#065f46' }}>
          {!diag
            ? (loading ? '正在采集实时告警矩阵...' : '等待矩阵数据加载...')
            : hasBad
              ? `${diag.headline}（覆盖 ${diag.bad_cells} / ${diag.total_cells} 条异常链路，点击下方卡片在矩阵中聚焦高亮）`
              : `全网正常 · ${diag.total_cells} / ${diag.total_cells} 条监测链路均无异常`}
        </Typography>
        {diag && (diag.unreachable_probes || []).length > 0 && (
          <Badge tone="orange">不可达探针: {diag.unreachable_probes.join('、')}</Badge>
        )}
        <Box sx={{ flex: 1 }} />
        {focusIdx >= 0 && (
          <Button size="small" variant="outlined" onClick={() => onFocus(focusIdx)}
            sx={{ py: '2px', px: 1, fontSize: 12, minWidth: 0, color: '#b91c1c', borderColor: '#fca5a5', bgcolor: '#fff' }}>
            取消高亮
          </Button>
        )}
        <ToggleButtonGroup exclusive size="small" value={mode} onChange={(_, v) => v && onMode(v)}
          sx={{ bgcolor: '#fff', '& .MuiToggleButton-root': { py: '3px', px: '10px', fontSize: 12, lineHeight: 1.2 } }}>
          <ToggleButton value="window" title="按当前所选时间窗（含历史回溯）的矩阵指标定位">矩阵窗口</ToggleButton>
          <ToggleButton value="alert" title="按主节点实时告警规则阈值定位（与企微告警完全同源）">告警规则</ToggleButton>
        </ToggleButtonGroup>
        {mode === 'alert' && (
          <Button size="small" variant="outlined" disabled={loading} onClick={onRefreshAlert}
            sx={{ py: '3px', px: 1, fontSize: 12, minWidth: 0, bgcolor: '#fff' }}>
            {loading ? '诊断中...' : '重算'}
          </Button>
        )}
      </Box>

      {hasBad && (
        <Box sx={{
          mt: 1.25, display: 'grid', gap: 1,
          gridTemplateColumns: 'repeat(auto-fill, minmax(290px, 1fr))',
        }}>
          {suspects.map((s, idx) => {
            const active = idx === focusIdx;
            const title = s.kind.startsWith('node_')
              ? s.node
              : `${s.node} ${s.kind === 'link_bi' ? '↔' : '→'} ${s.peer}`;
            return (
              <Box key={`${s.kind}|${s.node}|${s.peer || ''}|${idx}`} onClick={() => onFocus(idx)}
                sx={{
                  p: '10px 12px', borderRadius: '8px', cursor: 'pointer', userSelect: 'none',
                  bgcolor: active ? '#fef2f2' : '#fff',
                  border: `1.5px solid ${active ? '#ef4444' : palette.border}`,
                  boxShadow: active ? '0 0 0 2px rgba(239,68,68,.15)' : 'none',
                  transition: 'all .12s',
                  '&:hover': { borderColor: '#f87171', bgcolor: '#fffafa' },
                }}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap', mb: 0.5 }}>
                  <Badge tone={SUSPECT_TONE[s.kind] || 'red'}>{s.kind_label}</Badge>
                  <Typography component="span" sx={{ fontWeight: 800, fontSize: 13.5, color: palette.text }}>{title}</Typography>
                  <Box sx={{ flex: 1 }} />
                  <Badge tone="indigo">置信度 {s.confidence}%</Badge>
                </Box>
                <Typography sx={{ fontSize: 12, color: palette.text2, lineHeight: 1.45 }}>
                  {s.evidence}
                </Typography>
                <Box sx={{ mt: 0.5, display: 'flex', alignItems: 'center', gap: 1.25, fontSize: 11.5, color: palette.text3, fontFamily: mono }}>
                  <span>覆盖 {s.covered} 条异常</span>
                  {s.max_loss > 0 && <span>峰值丢包 {Number(s.max_loss).toFixed(1)}%</span>}
                  {s.max_delay > 0 && <span>峰值延迟 {Number(s.max_delay).toFixed(1)}ms</span>}
                  <Box sx={{ flex: 1 }} />
                  <Box component="span" sx={{ color: active ? '#b91c1c' : palette.primary, fontFamily: 'inherit', fontWeight: 600 }}>
                    {active ? '已高亮' : '矩阵高亮 →'}
                  </Box>
                </Box>
              </Box>
            );
          })}
        </Box>
      )}
    </Box>
  );
}

