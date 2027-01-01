import { useEffect, useMemo, useRef, useState } from 'react';
import { Dialog, useMediaQuery } from '@mui/material';
import { ChevronDown, X } from 'lucide-react';
import EChart from './EChart';
import { Spinner } from './ui';
import { useToast } from './Feedback';
import { Button } from './shadcn/button';
import { Dot, Segmented, Tag } from './shadcn/primitives';
import { aggregationHint, alignSeries, linkChartOption, trimTrailingGap } from '../charts';
import { fmtBeijing, fmtMs, fromInputTime, getJSON, pingUrlWithRange, rangeFromPreset, sanitizeSeries, toInputTime } from '../api';
import { DEFAULT_PRESETS } from './TimeFilter';
import { DiagBody } from '../pages/topology/DiagDialog';
import { palette } from '../theme';
import { cn } from '../lib/utils';

const toMs = (s) => new Date(String(s).replace(' ', 'T') + '+08:00').getTime();
const coarsePointer = () => typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
const BLUE = '#0b84c6';

// 时间段正好是「到现在为止的 N 分钟」时归到对应预设, 否则算自定义
function presetOf(r) {
  if (!r.start || !r.end || Math.abs(Date.now() - toMs(r.end)) > 5 * 60000) return 'custom';
  const mins = Math.round((toMs(r.end) - toMs(r.start)) / 60000);
  const hit = DEFAULT_PRESETS.find((p) => Math.abs(p.v - mins) <= 1);
  return hit ? hit.v : 'custom';
}

function summarize(d) {
  if (!d || !Array.isArray(d.avgdelay)) return null;
  const nums = (k) => sanitizeSeries(d[k]).filter((v) => v != null);
  const loss = sanitizeSeries(d.losspk);
  // 全丢的采样点没有延迟, 不计入均值
  const avg = sanitizeSeries(d.avgdelay).filter((v, i) => v != null && v > 0 && !(loss[i] >= 100));
  const ls = loss.filter((v) => v != null);
  if (!avg.length && !ls.length) return null;
  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const max = (a) => a.reduce((x, y) => Math.max(x, y), 0);
  return { avg: mean(avg), max: max([...nums('maxdelay'), ...avg]), loss: mean(ls) || 0, peakLoss: max(ls), jitter: mean(nums('jitter')) };
}

function ruleText(d) {
  const r = d.rule || {};
  const parts = [];
  if (Number(r.Thdavgdelay) > 0) parts.push(`延迟 ≥ ${r.Thdavgdelay} ms`);
  if (Number(r.Thdloss) > 0) parts.push(`丢包 ≥ ${r.Thdloss}%`);
  if (Number(r.Thdjitter) > 0) parts.push(`抖动 ≥ ${r.Thdjitter} ms`);
  return parts.length ? `${parts.join(' 或 ')}，满 ${d.occ} 次` : '未设置阈值';
}

/**
 * 历史曲线弹窗。
 * chart = { title, apiurl, start, end, reverseUrl?, diagUrl? }; title 形如「A → B (ip)」
 */
export default function PingChartDialog({ chart, onClose }) {
  const toast = useToast();
  const [mode, setMode] = useState('fwd'); // 'fwd' | 'rev' | 'bi'
  const [range, setRange] = useState({ start: '', end: '' });
  const [draft, setDraft] = useState(null); // 自定义时间的输入, null = 未展开
  const [fwd, setFwd] = useState(null);
  const [rev, setRev] = useState(null);
  const [diag, setDiag] = useState(null);
  const [showDiag, setShowDiag] = useState(false);
  const [loading, setLoading] = useState(false);
  const [stack, setStack] = useState([]);
  const [hidden, setHidden] = useState(() => new Set(['max', 'min', 'jitter']));
  const origin = useRef(null);
  const seq = useRef(0);
  const live = useRef({});
  const touch = useMemo(coarsePointer, []);
  const fullScreen = useMediaQuery('(max-width:600px)');
  const hasReverse = !!(chart && chart.reverseUrl);

  const load = (r) => {
    const my = ++seq.current;
    setRange(r);
    setLoading(true);
    const get = (url) => getJSON(pingUrlWithRange(url, r.start, r.end), { timeout: 60000 });
    const jobs = [get(chart.apiurl).then((d) => { if (my === seq.current) setFwd(d); })
      .catch(() => { if (my === seq.current) { setFwd(null); toast('获取数据失败（时间跨度过大或节点超时）', 'err'); } })];
    if (chart.reverseUrl) jobs.push(get(chart.reverseUrl).then((d) => { if (my === seq.current) setRev(d); }).catch(() => { if (my === seq.current) setRev({ _err: true }); }));
    Promise.all(jobs).then(() => { if (my === seq.current) setLoading(false); });
  };

  useEffect(() => {
    if (!chart) { seq.current++; return undefined; }
    const r = chart.start && chart.end ? { start: chart.start, end: chart.end } : rangeFromPreset(120);
    origin.current = r;
    setMode(chart.reverseUrl ? 'bi' : 'fwd');
    setStack([]); setDraft(null); setFwd(null); setRev(null); setDiag(null); setShowDiag(false);
    load(r);
    if (!chart.diagUrl) return undefined;
    const ctrl = new AbortController();
    getJSON(chart.diagUrl, { timeout: 15000, signal: ctrl.signal })
      .then((d) => setDiag(d.status === 'true' ? d : { _err: d.info || '查询失败' }))
      .catch(() => { if (!ctrl.signal.aborted) setDiag({ _err: '源节点不可达' }); });
    return () => ctrl.abort();
  }, [chart]); // eslint-disable-line react-hooks/exhaustive-deps

  const revOk = rev && !rev._err ? rev : null;
  const main = useMemo(() => trimTrailingGap(mode === 'rev' ? revOk : fwd), [mode, fwd, revOk]);
  live.current = { main, range };

  const items = useMemo(() => {
    if (mode === 'bi') {
      return [
        { id: 'fwd', name: '正向延迟', color: palette.primary, kind: 'ms', key: 'avgdelay' },
        { id: 'rev', name: '反向延迟', color: BLUE, kind: 'ms', key: 'avgdelay', other: true },
        { id: 'floss', name: '正向丢包', color: palette.red, kind: 'loss', key: 'losspk' },
        { id: 'rloss', name: '反向丢包', color: '#e58a2f', kind: 'loss', key: 'losspk', other: true },
      ];
    }
    return [
      { id: 'avg', name: '平均延迟', color: mode === 'rev' ? BLUE : palette.primary, kind: 'ms', key: 'avgdelay' },
      { id: 'max', name: '最大延迟', color: '#8b7bd8', kind: 'ms', key: 'maxdelay' },
      { id: 'min', name: '最小延迟', color: '#86c9a0', kind: 'ms', key: 'mindelay' },
      { id: 'jitter', name: '抖动', color: palette.yellow, kind: 'ms', key: 'jitter' },
      { id: 'loss', name: '丢包', color: palette.red, kind: 'loss', key: 'losspk' },
    ];
  }, [mode]);

  const option = useMemo(() => {
    const lc = (main && main.lastcheck) || [];
    return linkChartOption({
      lastcheck: lc, slider: touch,
      series: items.filter((s) => !hidden.has(s.id)).map((s) => ({ ...s, values: s.other ? alignSeries(lc, revOk, s.key) : (main && main[s.key]) || [] })),
    });
  }, [main, revOk, items, hidden, touch]);
  const sum = useMemo(() => summarize(main), [main]);

  const chartRef = useRef(null);
  useEffect(() => {
    const c = chartRef.current && chartRef.current.instance;
    if (!c || touch) return;
    c.dispatchAction({ type: 'takeGlobalCursor', key: 'brush', brushOption: { brushType: 'lineX', brushMode: 'single' } });
  }, [option, touch]);

  const zoomTo = (i0, i1) => {
    const { main: d, range: cur } = live.current;
    const lc = (d && d.lastcheck) || [];
    if (!chart || lc.length < 2) return;
    const a = Math.max(0, Math.min(i0, i1));
    const b = Math.min(lc.length - 1, Math.max(i0, i1));
    if (b - a < 1 || (a === 0 && b === lc.length - 1)) return;
    const step = (parseInt(d.step, 10) || 10) * 1000;
    const startMs = Math.floor(toMs(lc[a]) / 60000) * 60000;
    const endMs = Math.max(Math.ceil((toMs(lc[b]) + step) / 60000) * 60000, startMs + 2 * 60000);
    const next = { start: fmtBeijing(new Date(startMs)), end: fmtBeijing(new Date(endMs)) };
    if (next.start === cur.start && next.end === cur.end) return;
    setStack((s) => [...s, cur]);
    load(next);
  };
  const jump = (r) => { origin.current = r; setStack([]); load(r); };
  const pick = (v) => {
    if (v === 'custom') { setDraft(range); return; }
    setDraft(null);
    jump(rangeFromPreset(v));
  };
  const applyDraft = () => {
    if (!draft.start || !draft.end || draft.start >= draft.end) { toast('请选择正确的起止时间', 'err'); return; }
    jump(draft);
  };

  const onEvents = useMemo(() => ({
    brushEnd: (p, c) => {
      const area = p && p.areas && p.areas[0];
      c.dispatchAction({ type: 'brush', areas: [] });
      if (area && area.coordRange) zoomTo(Math.round(area.coordRange[0]), Math.round(area.coordRange[1]));
    },
    datazoom: (p, c) => {
      const n = ((live.current.main && live.current.main.lastcheck) || []).length - 1;
      const z = (c.getOption().dataZoom || [])[0];
      if (!z || n < 1) return;
      zoomTo(z.startValue != null ? z.startValue : Math.round((z.start / 100) * n), z.endValue != null ? z.endValue : Math.round((z.end / 100) * n));
    },
  }), [chart]); // eslint-disable-line react-hooks/exhaustive-deps

  const [, name, ip] = /^(.*?)(?:\s*\(([^)]*)\))?$/.exec((chart && chart.title) || '') || [];
  const ruleOk = diag && !diag._err;
  const alerting = ruleOk && diag.verdict === 'alerting';
  const status = !ruleOk ? null : alerting
    ? ['bad', diag.bad_loss > 0 ? '丢包超阈值' : diag.bad_delay > 0 ? '延迟超阈值' : '抖动超阈值']
    : diag.muted ? ['warn', '已屏蔽'] : ['ok', '未触发报警'];
  const showRule = chart && chart.diagUrl && mode !== 'rev';
  const num = (v) => (v == null ? '-' : fmtMs(v));
  const stats = [
    ['平均延迟', sum ? `${num(sum.avg)} ms` : '-'],
    ['最大延迟', sum ? `${num(sum.max)} ms` : '-'],
    ['丢包', sum ? `${sum.loss.toFixed(sum.loss > 0 && sum.loss < 1 ? 2 : 1)} %` : '-', sum && sum.peakLoss > 0 ? `最高 ${sum.peakLoss.toFixed(1)} %` : ''],
    ['抖动', sum && sum.jitter != null ? `${num(sum.jitter)} ms` : '-'],
  ];
  const input = 'h-[30px] min-w-0 rounded-[7px] border border-border bg-card px-2 text-[13px] max-[600px]:h-9 max-[600px]:flex-1';
  const empty = !loading && !((main && main.lastcheck) || []).length;
  const hint = [touch ? '拖动滑块可放大' : '在图上按住拖动可放大', aggregationHint(main && main.step)].filter(Boolean).join(' · ');

  return (
    <Dialog open={!!chart} onClose={onClose} fullScreen={fullScreen} fullWidth maxWidth={false} PaperProps={{ sx: { maxWidth: 900 } }} aria-label="链路历史曲线">
      <div className="flex min-h-[52px] items-center gap-2.5 border-b border-line px-5 max-[600px]:px-3.5">
        <h2 className="min-w-0 truncate font-mono text-[15px] font-semibold" title={ip}>{name}</h2>
        {status && <Tag tone={status[0]}>{status[1]}</Tag>}
        {loading && <Spinner />}
        <span className="flex-1" />
        <Button variant="ghost" size="icon" onClick={onClose} aria-label="关闭"><X /></Button>
      </div>
      <div className="overflow-y-auto">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-5 pt-4 max-[600px]:px-3.5">
          {hasReverse && <Segmented label="方向" value={mode} onChange={setMode} options={[{ v: 'fwd', label: '正向' }, { v: 'rev', label: '反向' }, { v: 'bi', label: '正反对照' }]} />}
          <Segmented label="时间范围" value={draft ? 'custom' : presetOf(range)} onChange={pick} options={[...DEFAULT_PRESETS, { v: 'custom', label: '自定义' }]} />
          <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1 max-[600px]:ml-0">
            {items.map((s) => {
              const off = hidden.has(s.id);
              return (
                <button key={s.id} type="button" aria-pressed={!off} title={off ? `显示${s.name}` : `隐藏${s.name}`}
                  onClick={() => setHidden((h) => { const n = new Set(h); if (off) n.delete(s.id); else n.add(s.id); return n; })}
                  className={cn('flex items-center gap-1.5 whitespace-nowrap rounded text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-primary/40', off && 'text-muted opacity-60')}>
                  <span className="size-[7px] rounded-full" style={{ background: off ? '#c9ced6' : s.color }} />{s.name}
                </button>
              );
            })}
          </div>
          {draft && (
            <div className="flex w-full flex-wrap items-center gap-1.5">
              <input type="datetime-local" aria-label="开始时间（北京时间）" className={input} value={toInputTime(draft.start)} onChange={(e) => setDraft((d) => ({ ...d, start: fromInputTime(e.target.value) }))} />
              <span className="text-muted">~</span>
              <input type="datetime-local" aria-label="结束时间（北京时间）" className={input} value={toInputTime(draft.end)} onChange={(e) => setDraft((d) => ({ ...d, end: fromInputTime(e.target.value) }))} />
              <Button variant="default" onClick={applyDraft}>应用</Button>
            </div>
          )}
        </div>
        <div className="relative h-[330px] px-4 pt-2 max-[600px]:h-[300px] max-[600px]:px-2">
          <EChart ref={chartRef} option={option} onEvents={onEvents} height="100%" initOpts={{ renderer: 'canvas', useDirtyRect: true }} />
          {empty && <div className="absolute inset-0 grid place-items-center text-[13px] text-muted">{mode === 'rev' ? '反向没有探测数据' : '该时间段没有数据'}</div>}
        </div>
        <div className="flex min-h-9 flex-wrap items-center gap-2 px-5 pb-2 pt-1 text-xs text-muted max-[600px]:px-3.5">
          <span>{hint}</span>
          {mode === 'bi' && rev && rev._err && <span className="text-warn">反向数据获取失败</span>}
          <span className="flex-1" />
          {stack.length > 0 && (
            <>
              <span className="tabular-nums">{range.start} ~ {range.end}</span>
              <Button onClick={() => { load(stack[stack.length - 1]); setStack(stack.slice(0, -1)); }}>返回上一级</Button>
              <Button variant="ghost" onClick={() => { setStack([]); load(origin.current); }}>重置</Button>
            </>
          )}
        </div>
        <div className={cn('grid border-t border-line max-[700px]:grid-cols-2', showRule ? 'grid-cols-[repeat(4,1fr)_1.5fr]' : 'grid-cols-4')}>
          {stats.map(([k, v, sub]) => (
            <div key={k} className="min-w-0 border-r border-line px-5 py-3 max-[700px]:border-b max-[700px]:px-3.5">
              <div className="text-xs text-muted">{k}</div>
              <div className="truncate text-[13px] font-semibold tabular-nums">{v}{sub && <span className="ml-1.5 text-xs font-normal text-muted">{sub}</span>}</div>
            </div>
          ))}
          {showRule && (
            <button type="button" aria-expanded={showDiag} disabled={!diag} onClick={() => setShowDiag((v) => !v)}
              className="min-w-0 px-5 py-3 text-left outline-none hover:bg-accent/60 focus-visible:bg-accent max-[700px]:col-span-2 max-[700px]:px-3.5">
              <span className="flex items-center gap-1 text-xs text-muted">报警规则<ChevronDown className={cn('size-3.5 transition-transform', showDiag && 'rotate-180')} /></span>
              <span className="block text-[13px] font-semibold">{!diag ? '查询中' : diag._err || ruleText(diag)}</span>
            </button>
          )}
        </div>
        {showRule && showDiag && diag && (
          <div className="border-t border-line px-5 py-4 text-[13px] max-[600px]:px-3.5">
            {diag._err ? <span className="flex items-center gap-2"><Dot tone="neutral" />{diag._err}</span> : <DiagBody d={diag} />}
          </div>
        )}
      </div>
    </Dialog>
  );
}
