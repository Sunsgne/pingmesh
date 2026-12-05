import { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Button, Dialog, DialogContent, DialogTitle, IconButton, Stack, Tab, Tabs, TextField, Typography, useMediaQuery } from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import EChart from './EChart';
import { Badge, Spinner } from './ui';
import { useToast } from './Feedback';
import { aggregationHint, bigChartOption } from '../charts';
import { fmtBeijing, fmtMs, fromInputTime, getJSON, nestedQs, pingUrlWithRange, rangeFromPreset, toInputTime } from '../api';
import { mono, palette } from '../theme';

const timeGroup = { display: 'flex', alignItems: 'center', gap: 1.25, '@media (max-width:600px)': { width: '100%' } };
const timeInput = { width: 200, '@media (max-width:600px)': { flex: 1, width: 'auto' } };
const toMs = (s) => new Date(String(s).replace(' ', 'T') + '+08:00').getTime();
const coarsePointer = () => typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(pointer: coarse)').matches;

function calcSummary(d) {
  if (!d || !Array.isArray(d.avgdelay) || d.avgdelay.length === 0) return null;
  let sumD = 0; let okN = 0; let maxD = 0; let sumL = 0; let maxL = 0; let lossN = 0;
  const n = d.avgdelay.length;
  for (let i = 0; i < n; i++) {
    const rawL = d.losspk && d.losspk[i];
    const rawA = d.avgdelay[i];
    const hasL = rawL !== undefined && rawL !== null && rawL !== '' && rawL !== '-';
    const hasA = rawA !== undefined && rawA !== null && rawA !== '' && rawA !== '-';
    const l = hasL ? Number(rawL) : NaN;
    const avg = hasA ? Number(rawA) : NaN;
    if (Number.isFinite(l)) {
      sumL += l;
      lossN++;
      if (l > maxL) maxL = l;
    }
    if ((!Number.isFinite(l) || l < 100) && Number.isFinite(avg) && avg > 0) {
      sumD += avg;
      okN++;
      if (avg > maxD) maxD = avg;
    }
  }
  const validPoints = Math.max(lossN, okN);
  if (validPoints === 0) return null;
  return {
    avgDelay: okN ? sumD / okN : 0,
    maxDelay: maxD,
    avgLoss: lossN ? sumL / lossN : 0,
    maxLoss: maxL,
    points: validPoints,
  };
}

/**
 * 历史曲线弹窗。
 * chart = { title, apiurl, start, end, reverseUrl?, reverseTitle?, diagUrl?, fromName?, toName? }
 */
export default function PingChartDialog({ chart, onClose }) {
  const toast = useToast();
  const [tab, setTab] = useState('fwd'); // 'fwd' | 'bi' | 'diag'
  const [range, setRange] = useState({ start: '', end: '' });
  const [data, setData] = useState(null);
  const [revData, setRevData] = useState(null);
  const [diagData, setDiagData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [revLoading, setRevLoading] = useState(false);
  const [diagLoading, setDiagLoading] = useState(false);
  const [hint, setHint] = useState('');
  const [stack, setStack] = useState([]);
  const origin = useRef(null);
  const chartRef = useRef(null);
  const dataRef = useRef(null);
  const rangeRef = useRef(range);
  rangeRef.current = range;
  const touch = useMemo(coarsePointer, []);

  const hasReverse = !!(chart && chart.reverseUrl);
  const hasDiag = !!(chart && chart.diagUrl);

  const seq = useRef(0);
  const load = (apiurl, start, end) => {
    const my = ++seq.current;
    setLoading(true);
    setHint('');
    getJSON(pingUrlWithRange(apiurl, start, end), { timeout: 60000 })
      .then((d) => { if (my === seq.current) { dataRef.current = d; setData(d); setHint(aggregationHint(d.step)); } })
      .catch(() => { if (my === seq.current) toast('获取数据失败（时间跨度过大或节点超时）', 'err'); })
      .finally(() => { if (my === seq.current) setLoading(false); });
  };

  const loadReverse = (revUrl, start, end) => {
    if (!revUrl) return;
    setRevLoading(true);
    getJSON(pingUrlWithRange(revUrl, start, end), { timeout: 60000 })
      .then((d) => setRevData(d))
      .catch(() => setRevData({ _err: true }))
      .finally(() => setRevLoading(false));
  };

  const loadDiag = (diagUrl, start, end) => {
    if (!diagUrl) return;
    setDiagLoading(true);
    const sep = diagUrl.includes('?') ? '&' : '?';
    const isProxy = diagUrl.includes('/api/proxy.json');
    const qs = start && end
      ? (isProxy ? nestedQs('/api/proxy.json', `?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`).replace(/^\?/, sep === '&' ? '%26' : '?') : `${sep}start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`)
      : '';
    getJSON(diagUrl + qs, { timeout: 15000 })
      .then((d) => setDiagData(d))
      .catch(() => setDiagData({ _err: true }))
      .finally(() => setDiagLoading(false));
  };

  useEffect(() => {
    if (!chart) { seq.current++; return; }
    const r = chart.start && chart.end ? { start: chart.start, end: chart.end } : rangeFromPreset(120);
    origin.current = r;
    setTab('fwd');
    setStack([]);
    setRange(r);
    setData(null);
    setRevData(null);
    setDiagData(null);
    dataRef.current = null;
    load(chart.apiurl, r.start, r.end);
  }, [chart]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!chart || !range.start || !range.end) return;
    if (tab === 'bi' && hasReverse && !revData && !revLoading) {
      loadReverse(chart.reverseUrl, range.start, range.end);
    }
    if (tab === 'diag' && hasDiag && !diagData && !diagLoading) {
      loadDiag(chart.diagUrl, range.start, range.end);
    }
  }, [tab, chart, hasReverse, hasDiag]); // eslint-disable-line react-hooks/exhaustive-deps

  const option = useMemo(() => bigChartOption(data), [data]);
  const revOption = useMemo(() => (revData && !revData._err ? bigChartOption(revData) : null), [revData]);
  const fwdSum = useMemo(() => calcSummary(data), [data]);
  const revSum = useMemo(() => (revData && !revData._err ? calcSummary(revData) : null), [revData]);

  useEffect(() => {
    const c = chartRef.current && chartRef.current.instance;
    if (!c || touch || tab !== 'fwd') return;
    c.dispatchAction({ type: 'takeGlobalCursor', key: 'brush', brushOption: { brushType: 'lineX', brushMode: 'single' } });
  }, [option, touch, tab]);

  const zoomTo = (i0, i1) => {
    const d = dataRef.current;
    const lc = (d && d.lastcheck) || [];
    if (!chart || lc.length < 2) return;
    const a = Math.max(0, Math.min(i0, i1));
    const b = Math.min(lc.length - 1, Math.max(i0, i1));
    if (b - a < 1 || (a === 0 && b === lc.length - 1)) return;
    const step = (parseInt(d.step, 10) || 10) * 1000;
    const startMs = Math.floor(toMs(lc[a]) / 60000) * 60000;
    let endMs = Math.ceil((toMs(lc[b]) + step) / 60000) * 60000;
    if (endMs - startMs < 2 * 60000) endMs = startMs + 2 * 60000;
    const next = { start: fmtBeijing(new Date(startMs)), end: fmtBeijing(new Date(endMs)) };
    const cur = rangeRef.current;
    if (next.start === cur.start && next.end === cur.end) return;
    setStack((s) => [...s, cur]);
    setRange(next);
    setRevData(null);
    setDiagData(null);
    load(chart.apiurl, next.start, next.end);
    if (tab === 'bi' && hasReverse) loadReverse(chart.reverseUrl, next.start, next.end);
  };
  const goto = (r) => {
    setRange(r);
    setRevData(null);
    setDiagData(null);
    if (chart) {
      load(chart.apiurl, r.start, r.end);
      if (tab === 'bi' && hasReverse) loadReverse(chart.reverseUrl, r.start, r.end);
      if (tab === 'diag' && hasDiag) loadDiag(chart.diagUrl, r.start, r.end);
    }
  };
  const back = () => {
    if (!stack.length) return;
    goto(stack[stack.length - 1]);
    setStack(stack.slice(0, -1));
  };
  const reset = () => { setStack([]); if (origin.current) goto(origin.current); };

  const onEvents = useMemo(() => ({
    brushEnd: (p, c) => {
      const area = p && p.areas && p.areas[0];
      c.dispatchAction({ type: 'brush', areas: [] });
      if (area && area.coordRange) zoomTo(Math.round(area.coordRange[0]), Math.round(area.coordRange[1]));
    },
    datazoom: (p, c) => {
      const lc = (dataRef.current && dataRef.current.lastcheck) || [];
      const z = (c.getOption().dataZoom || [])[0];
      if (!z || lc.length < 2) return;
      const n = lc.length - 1;
      const i0 = z.startValue != null ? z.startValue : Math.round((z.start / 100) * n);
      const i1 = z.endValue != null ? z.endValue : Math.round((z.end / 100) * n);
      zoomTo(i0, i1);
    },
  }), [chart]); // eslint-disable-line react-hooks/exhaustive-deps

  const fullScreen = useMediaQuery('(max-width:600px)');
  return (
    <Dialog open={!!chart} onClose={onClose} fullScreen={fullScreen} fullWidth maxWidth={false} PaperProps={{ sx: { maxWidth: 1240 } }}>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', borderBottom: `1px solid ${palette.border}`, py: 1.5, px: 2.5, gap: 1.5 }}>
        <Box component="span" sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 700 }}>
          {chart ? chart.title : '历史曲线'}
        </Box>
        {fwdSum && (
          <Stack direction="row" gap={1} sx={{ display: { xs: 'none', md: 'flex' }, flexShrink: 0 }}>
            <Badge tone="indigo">均值 {fmtMs(fwdSum.avgDelay)}ms</Badge>
            <Badge tone={fwdSum.maxLoss >= 5 ? 'red' : fwdSum.maxLoss > 0 ? 'yellow' : 'green'}>
              峰值丢包 {fwdSum.maxLoss.toFixed(1)}%
            </Badge>
          </Stack>
        )}
        <IconButton size="small" onClick={onClose} aria-label="关闭"><CloseIcon fontSize="small" /></IconButton>
      </DialogTitle>
      {(hasReverse || hasDiag) && (
        <Tabs value={tab} onChange={(_, v) => setTab(v)} sx={{ px: 2.5, minHeight: 38, borderBottom: `1px solid ${palette.border}`, '& .MuiTab-root': { minHeight: 38, py: 0.75, fontSize: 13, fontWeight: 600 } }}>
          <Tab value="fwd" label="正向趋势" />
          {hasReverse && <Tab value="bi" label="正反向对照" />}
          {hasDiag && <Tab value="diag" label="告警规则判定" />}
        </Tabs>
      )}
      <DialogContent sx={{ p: '20px !important', '@media (max-width:900px)': { p: '14px !important' } }}>
        <Stack direction="row" alignItems="center" gap={1.25} flexWrap="wrap" sx={{ mb: 2 }}>
          <Box sx={timeGroup}>
            <Typography sx={{ fontSize: 12.5, color: palette.text3, flex: 'none' }}>开始</Typography>
            <TextField size="small" type="datetime-local" value={toInputTime(range.start)} sx={timeInput}
              onChange={(e) => setRange((r) => ({ ...r, start: fromInputTime(e.target.value) }))} />
          </Box>
          <Box sx={timeGroup}>
            <Typography sx={{ fontSize: 12.5, color: palette.text3, flex: 'none' }}>结束</Typography>
            <TextField size="small" type="datetime-local" value={toInputTime(range.end)} sx={timeInput}
              onChange={(e) => setRange((r) => ({ ...r, end: fromInputTime(e.target.value) }))} />
          </Box>
          <Button size="small" variant="contained" onClick={() => {
            if (!chart) return;
            origin.current = range;
            setStack([]);
            goto(range);
          }}>查询</Button>
          {stack.length > 0 && <>
            <Button size="small" variant="outlined" onClick={back}>返回上一级</Button>
            <Button size="small" variant="text" onClick={reset}>重置</Button>
          </>}
          <Box sx={{ flex: 1 }} />
          {tab === 'fwd' && <Typography sx={{ fontSize: 12, color: palette.text3 }}>{touch ? '拖动下方滑块可放大' : '在图上按住拖动可框选放大'}</Typography>}
          {hint && <Typography sx={{ fontSize: 12, color: palette.text3 }}>{hint}</Typography>}
          {(loading || revLoading || diagLoading) && <Spinner />}
        </Stack>

        {tab === 'fwd' && fwdSum && (
          <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 1, mb: 2, '@media (max-width:600px)': { gridTemplateColumns: 'repeat(3, 1fr)' } }}>
            {[
              ['均值延迟', `${fmtMs(fwdSum.avgDelay)} ms`, palette.primary],
              ['峰值延迟', `${fmtMs(fwdSum.maxDelay)} ms`, palette.primary2],
              ['平均丢包', `${fwdSum.avgLoss.toFixed(2)} %`, fwdSum.avgLoss > 0 ? palette.yellow : palette.green],
              ['峰值丢包', `${fwdSum.maxLoss.toFixed(1)} %`, fwdSum.maxLoss >= 5 ? palette.red : fwdSum.maxLoss > 0 ? palette.yellow : palette.green],
              ['采样点数', `${fwdSum.points}`, palette.text2],
            ].map(([k, v, c]) => (
              <Box key={k} sx={{ p: '8px 12px', borderRadius: 2, border: `1px solid ${palette.border}`, bgcolor: '#fafbff' }}>
                <Typography sx={{ fontSize: 11, color: palette.text3 }}>{k}</Typography>
                <Typography sx={{ fontSize: 16, fontWeight: 800, fontFamily: mono, color: c, lineHeight: 1.2, mt: 0.25 }}>{v}</Typography>
              </Box>
            ))}
          </Box>
        )}
        {tab === 'fwd' && (
          <Box sx={{ height: 420, minHeight: 260, '@media (max-width:900px)': { height: 300 }, '@media (max-width:480px)': { height: 260 } }}>
            <EChart ref={chartRef} option={option} onEvents={onEvents} height="100%" initOpts={{ renderer: 'canvas', useDirtyRect: true }} />
          </Box>
        )}

        {tab === 'bi' && (
          <Stack gap={2}>
            <Box sx={{ p: 1.5, borderRadius: 2, border: `1px solid ${palette.border}`, bgcolor: '#fafbff' }}>
              <Stack direction="row" alignItems="center" gap={1} flexWrap="wrap" sx={{ mb: 1 }}>
                <Badge tone="indigo">正向</Badge>
                <Typography sx={{ fontSize: 13, fontWeight: 700 }}>{chart?.title}</Typography>
                {fwdSum && <Typography sx={{ fontSize: 12, color: palette.text2, fontFamily: mono }}>均值 {fmtMs(fwdSum.avgDelay)}ms · 峰值 {fmtMs(fwdSum.maxDelay)}ms · 均丢包 {fwdSum.avgLoss.toFixed(2)}%</Typography>}
              </Stack>
              <Box sx={{ height: 240 }}>
                <EChart option={option} height="100%" initOpts={{ renderer: 'canvas', useDirtyRect: true }} />
              </Box>
            </Box>
            <Box sx={{ p: 1.5, borderRadius: 2, border: `1px solid ${palette.border}`, bgcolor: '#fafbff' }}>
              <Stack direction="row" alignItems="center" gap={1} flexWrap="wrap" sx={{ mb: 1 }}>
                <Badge tone="green">反向</Badge>
                <Typography sx={{ fontSize: 13, fontWeight: 700 }}>{chart?.reverseTitle || '反向链路'}</Typography>
                {revSum && <Typography sx={{ fontSize: 12, color: palette.text2, fontFamily: mono }}>均值 {fmtMs(revSum.avgDelay)}ms · 峰值 {fmtMs(revSum.maxDelay)}ms · 均丢包 {revSum.avgLoss.toFixed(2)}%</Typography>}
              </Stack>
              {revData && revData._err ? (
                <Typography sx={{ py: 4, textAlign: 'center', color: palette.text3, fontSize: 13 }}>反向节点无探测数据或连接超时</Typography>
              ) : (
                <Box sx={{ height: 240 }}>
                  {revOption ? <EChart option={revOption} height="100%" initOpts={{ renderer: 'canvas', useDirtyRect: true }} /> : <Box sx={{ py: 6, textAlign: 'center' }}><Spinner /></Box>}
                </Box>
              )}
            </Box>
          </Stack>
        )}

        {tab === 'diag' && (
          <Box sx={{ p: 2, borderRadius: 2, border: `1px solid ${palette.border}`, bgcolor: '#fafbff' }}>
            {diagLoading && <Box sx={{ py: 4, textAlign: 'center' }}><Spinner /></Box>}
            {!diagLoading && diagData && diagData._err && (
              <Typography sx={{ color: palette.red, fontSize: 13 }}>获取告警判定详情失败（可能目标未配置告警规则或节点不可达）</Typography>
            )}
            {!diagLoading && diagData && !diagData._err && (
              <Stack gap={1.5}>
                <Stack direction="row" alignItems="center" gap={1.25} flexWrap="wrap">
                  <Badge tone={diagData.alert ? 'red' : 'green'} dot>{diagData.alert ? '当前触发告警' : '规则判定正常'}</Badge>
                  <Typography sx={{ fontSize: 13.5, fontWeight: 700 }}>{diagData.reason || (diagData.alert ? '存在指标越界' : '窗口内所有采样均在阈值内')}</Typography>
                </Stack>
                <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 1.25 }}>
                  {[
                    ['判定窗口', `${diagData.window || diagData.thdchecksec || '-'} 秒`],
                    ['触发次数门槛', `≥ ${diagData.occ || diagData.thdoccnum || '-'} 次`],
                    ['窗口采样数', `${diagData.samples ?? diagData.total ?? '-'} 个`],
                    ['越界采样数', `${diagData.bad ?? diagData.breaches ?? '-'} 个`],
                    ['延迟阈值', diagData.thdavgdelay ? `${diagData.thdavgdelay} ms` : '-'],
                    ['丢包阈值', diagData.thdloss ? `${diagData.thdloss} %` : '-'],
                    ['实测均延迟', diagData.avgdelay != null ? `${fmtMs(diagData.avgdelay)} ms` : '-'],
                    ['实测均丢包', diagData.loss != null ? `${Number(diagData.loss).toFixed(2)} %` : '-'],
                  ].map(([k, v]) => (
                    <Box key={k} sx={{ p: '10px 12px', bgcolor: '#fff', borderRadius: 1.5, border: `1px solid ${palette.border}` }}>
                      <Typography sx={{ fontSize: 11.5, color: palette.text3 }}>{k}</Typography>
                      <Typography sx={{ fontSize: 15, fontWeight: 700, fontFamily: mono, mt: 0.25 }}>{v}</Typography>
                    </Box>
                  ))}
                </Box>
              </Stack>
            )}
          </Box>
        )}
      </DialogContent>
    </Dialog>
  );
}
