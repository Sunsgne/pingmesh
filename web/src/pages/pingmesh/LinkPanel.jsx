import { useEffect, useMemo } from 'react';
import { ArrowUpDown, X } from 'lucide-react';
import EChart from '../../components/EChart';
import { usePingSeries } from '../../components/PingCard';
import { Button } from '../../components/shadcn/button';
import { Kbd, Tag } from '../../components/shadcn/primitives';
import { linkChartOption, trimTrailingGap } from '../../charts';
import { delayLevel, delayRisePct, nodeBase, nodeName, rangeFromPreset, timeWindowLabel } from '../../api';
import { lastedText } from '../../lib/faults';
import { palette } from '../../theme';
import { cityOf, cn } from '../../lib/utils';

const ms = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? (n < 10 ? n.toFixed(1) : n.toFixed(0)) : '-'; };
const isBad = (c) => c && c.points > 0 && delayLevel(c.avgdelay, c.loss, c.baseline) >= 3;
const short = (name) => cityOf(name) || name;

/** 矩阵右侧的链路详情: 点格子后同屏查看, 不遮挡矩阵 */
export default function LinkPanel({ cfg, meshData, src, dst, mins, custom, tick, events, onSwap, onClose, onFull, onMtr, onMute }) {
  const srcName = nodeName(cfg, src);
  const dstName = nodeName(cfg, dst);
  const cellOf = (a, b) => ((meshData[a] && meshData[a].cells) || {})[b];
  const c = cellOf(src, dst);
  const rev = cellOf(dst, src);
  const span = Math.max(mins, 60);
  const range = useMemo(() => custom || rangeFromPreset(span), [custom, span, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const { data, failed } = usePingSeries(`${nodeBase(cfg, src)}/api/ping.json?ip=${dst}`, range);
  const baseline = c ? Number(c.baseline) || 0 : 0;
  const option = useMemo(() => {
    const d = trimTrailingGap(data);
    return linkChartOption({
      lastcheck: (d && d.lastcheck) || [], compact: true, baseline,
      series: [
        { name: '延迟', color: palette.primary, kind: 'ms', values: (d && d.avgdelay) || [] },
        { name: '丢包', color: palette.red, kind: 'loss', values: (d && d.losspk) || [] },
      ],
    });
  }, [data, baseline]);

  // 同源的其他目标 / 同目标的其他源: 用来区分是线路问题还是节点问题
  const srcOthers = Object.entries((meshData[src] && meshData[src].cells) || {}).filter(([t, x]) => t !== src && t !== dst && x && x.points > 0).map(([, x]) => x);
  const dstOthers = Object.keys(meshData).filter((a) => a !== src && a !== dst).map((a) => cellOf(a, dst)).filter((x) => x && x.points > 0);

  useEffect(() => {
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      const el = e.target;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      if (document.querySelector('[role="dialog"],[role="presentation"].MuiPopover-root')) return;
      const k = e.key.toLowerCase();
      if (k === 'escape') onClose();
      else if (k === 'm') onMtr();
      else if (k === 'f') onFull();
      else if (k === 's' && onMute) onMute();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  if (!c) return null;
  const lvl = delayLevel(c.avgdelay, c.loss, c.baseline);
  const rise = delayRisePct(c.avgdelay, c.baseline);
  const status = c.loss >= 5 ? ['bad', '丢包超阈值'] : lvl >= 2 ? ['warn', '延迟偏离基线'] : ['ok', '正常'];
  const lasted = lastedText(events, srcName, dstName);
  const where = cityOf(srcName) && cityOf(dstName) ? `${cityOf(srcName)}到${cityOf(dstName)}` : `${src} → ${dst}`;
  const group = (list) => {
    const bad = list.filter(isBad);
    const late = list.filter((x) => delayLevel(x.avgdelay, 0, x.baseline) >= 3).length;
    const lossy = bad.filter((x) => x.loss >= 20).length;
    return [[late ? `${late} 条升高` : '正常', late > 0], [lossy ? `${lossy} 条丢包` : '正常', lossy > 0]];
  };
  const rows = [
    ...(rev ? [[`反向 ${short(dstName)} → ${short(srcName)}`, [`${ms(rev.avgdelay)} ms`, delayLevel(rev.avgdelay, 0, rev.baseline) >= 2], [`${(Number(rev.loss) || 0).toFixed(1)}%`, rev.loss >= 5]]] : []),
    [`${short(srcName)}到其他 ${srcOthers.length} 个节点`, ...group(srcOthers)],
    [`其他 ${dstOthers.length} 个节点到${short(dstName)}`, ...group(dstOthers)],
  ];
  return (
    <aside aria-label="链路详情" className="flex h-full w-[350px] shrink-0 flex-col overflow-y-auto border-l border-border bg-card px-[18px] py-3.5 animate-[pm-slide_.16s_ease-out]">
      <div className="flex items-center gap-1">
        <Tag tone={status[0]}>{status[1]}</Tag>
        <span className="flex-1" />
        {rev && <Button variant="ghost" size="icon" onClick={onSwap} aria-label="查看反方向" title="查看反方向"><ArrowUpDown /></Button>}
        <Button variant="ghost" size="icon" onClick={onClose} aria-label="关闭" title="关闭 (Esc)"><X /></Button>
      </div>
      <div className="mt-2 break-words font-mono text-[15px] font-semibold" title={`${src} → ${dst}`}>{srcName} → {dstName}</div>
      <div className="mt-0.5 text-xs text-muted">{where}{lasted ? `，异常已持续 ${lasted}` : ''}</div>
      <div className="mt-3.5 grid grid-cols-4 rounded-[9px] border border-border">
        {[['平均', ms(c.avgdelay), 'ms'], ['最大', ms(c.maxdelay), 'ms'], ['丢包', (Number(c.loss) || 0).toFixed(1), '%'], ['抖动', ms(c.jitter), 'ms']].map(([k, v, u]) => (
          <div key={k} className="min-w-0 border-r border-line px-2.5 py-2 last:border-0">
            <div className="text-xs text-muted">{k}</div>
            <div className="truncate tabular-nums"><b className={cn('text-[15px] font-semibold', k === '丢包' && c.loss > 0 && 'text-danger')}>{v}</b> <span className="text-[11px] text-muted">{u}</span></div>
          </div>
        ))}
      </div>
      <div className="mt-3.5 flex items-baseline gap-2 text-[13px]">
        <b className="font-semibold">延迟与丢包</b>
        <span className="text-xs text-muted">{custom ? '所选时段' : timeWindowLabel(span, null)}{rise == null ? ' · 基线采集中' : ` · 较基线 ${rise >= 0 ? '+' : ''}${rise.toFixed(1)}%`}</span>
      </div>
      <div className="mt-1 h-[150px] shrink-0">
        {failed ? <div className="grid h-full place-items-center text-xs text-muted">曲线获取失败</div>
          : data ? <EChart option={option} height="100%" /> : <div className="h-full animate-pulse rounded bg-accent" />}
      </div>
      <div className="mt-3.5 rounded-[9px] border border-border">
        <table className="w-full text-[13px] [&_td]:border-t [&_td]:border-line [&_:is(td,th)]:px-3 [&_:is(td,th)]:py-2 [&_th]:text-xs [&_th]:font-normal [&_th]:text-muted [&_:is(td,th):not(:first-child)]:whitespace-nowrap [&_:is(td,th):not(:first-child)]:pl-0 [&_:is(td,th):not(:first-child)]:text-right">
          <thead><tr><th className="text-left">对照</th><th>延迟</th><th>丢包</th></tr></thead>
          <tbody>
            {rows.map(([label, d, l]) => (
              <tr key={label}><td>{label}</td><td className={cn('tabular-nums', d[1] && 'text-warn')}>{d[0]}</td><td className={cn('tabular-nums', l[1] && 'text-danger')}>{l[0]}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="min-h-3.5 flex-1" />
      <div className="flex flex-wrap gap-2">
        <Button variant="default" onClick={onMtr}>运行 MTR <Kbd className="border-white/40 bg-transparent text-white">M</Kbd></Button>
        {onMute && <Button onClick={onMute}>屏蔽 <Kbd>S</Kbd></Button>}
        <Button onClick={onFull}>完整曲线 <Kbd>F</Kbd></Button>
      </div>
    </aside>
  );
}
