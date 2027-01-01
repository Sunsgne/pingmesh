import { useEffect, useMemo } from 'react';
import { ArrowUpDown, X } from 'lucide-react';
import EChart from '../../components/EChart';
import { usePingSeries } from '../../components/PingCard';
import { Button } from '../../components/shadcn/button';
import { Kbd, Tag } from '../../components/shadcn/primitives';
import { miniChartOption } from '../../charts';
import { delayLevel, delayRisePct, nodeBase, nodeName, rangeFromPreset } from '../../api';
import { cityOf, cn } from '../../lib/utils';

const ms = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? (n < 10 ? n.toFixed(2) : n < 100 ? n.toFixed(1) : n.toFixed(0)) : '-'; };
const isBad = (c) => c && c.points > 0 && delayLevel(c.avgdelay, c.loss, c.baseline) >= 3;

/** 矩阵右侧的链路详情: 点格子后同屏查看, 不遮挡矩阵 */
export default function LinkPanel({ cfg, meshData, src, dst, mins, custom, tick, onSwap, onClose, onFull, onMtr, onMute }) {
  const srcName = nodeName(cfg, src);
  const dstName = nodeName(cfg, dst);
  const cellOf = (a, b) => ((meshData[a] && meshData[a].cells) || {})[b];
  const c = cellOf(src, dst);
  const rev = cellOf(dst, src);
  const range = useMemo(() => custom || rangeFromPreset(Math.max(mins, 60)), [custom, mins, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const { data, failed } = usePingSeries(`${nodeBase(cfg, src)}/api/ping.json?ip=${dst}`, range);
  const option = useMemo(() => miniChartOption(data), [data]);

  // 同源的其他目标 / 同目标的其他源: 用来区分是线路问题还是节点问题
  const srcOthers = Object.entries((meshData[src] && meshData[src].cells) || {}).filter(([t, x]) => t !== src && t !== dst && x && x.points > 0);
  const dstOthers = Object.keys(meshData).filter((a) => a !== src && a !== dst).map((a) => cellOf(a, dst)).filter((x) => x && x.points > 0);
  const srcBad = srcOthers.filter(([, x]) => isBad(x)).length;
  const dstBad = dstOthers.filter(isBad).length;

  useEffect(() => {
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      const el = e.target;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      if (document.querySelector('[role="dialog"]')) return;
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
  const status = lvl >= 3 ? ['bad', c.loss >= 20 ? '丢包严重' : '延迟明显升高'] : lvl >= 2 ? ['warn', c.loss >= 5 ? '有丢包' : '延迟升高'] : ['ok', '正常'];
  const city = [cityOf(srcName), cityOf(dstName)];
  return (
    <aside aria-label="链路详情" className="sticky top-[68px] flex flex-col gap-3.5 self-start rounded-[10px] border border-border bg-card p-4 shadow-card animate-[pm-slide_.16s_ease-out]">
      <div className="flex items-center gap-1">
        <Tag tone={status[0]}>{status[1]}</Tag>
        <span className="flex-1" />
        {rev && <Button variant="ghost" size="icon" onClick={onSwap} aria-label="查看反方向" title="查看反方向"><ArrowUpDown /></Button>}
        <Button variant="ghost" size="icon" onClick={onClose} aria-label="关闭" title="关闭 (Esc)"><X /></Button>
      </div>
      <div>
        <div className="break-words font-mono text-[15px] font-semibold">{srcName} → {dstName}</div>
        <div className="mt-0.5 text-xs text-muted">{city[0] && city[1] ? `${city[0]}到${city[1]} · ` : ''}{src} → {dst}</div>
      </div>
      <div className="grid grid-cols-4 rounded-[9px] border border-border">
        {[['平均', ms(c.avgdelay), 'ms'], ['最大', ms(c.maxdelay), 'ms'], ['丢包', (Number(c.loss) || 0).toFixed(1), '%'], ['抖动', ms(c.jitter), 'ms']].map(([k, v, u]) => (
          <div key={k} className="min-w-0 border-r border-line px-2.5 py-2 last:border-0">
            <div className="text-xs text-muted">{k}</div>
            <div className="truncate tabular-nums"><b className={cn('text-[15px] font-semibold', k === '丢包' && c.loss > 0 && 'text-danger')}>{v}</b> <span className="text-[11px] text-muted">{u}</span></div>
          </div>
        ))}
      </div>
      <div>
        <div className="mb-1 flex items-baseline gap-2 text-[13px]">
          <b className="font-semibold">延迟与丢包</b>
          <span className="text-xs text-muted">{rise == null ? '基线采集中' : `基线 ${ms(c.baseline)} ms，当前 ${rise >= 0 ? '+' : ''}${rise.toFixed(1)}%`}</span>
        </div>
        <div className="h-40">
          {failed ? <div className="grid h-full place-items-center text-xs text-muted">曲线获取失败</div>
            : data ? <EChart option={option} height="100%" /> : <div className="h-full animate-pulse rounded bg-accent" />}
        </div>
      </div>
      <table className="w-full text-[13px] [&_td]:border-t [&_td]:border-line [&_td]:py-2 [&_th]:pb-1.5 [&_th]:text-xs [&_th]:font-normal [&_th]:text-muted [&_:is(td,th):not(:first-child)]:text-right">
        <thead><tr><th className="text-left">对照</th><th>结果</th></tr></thead>
        <tbody>
          {rev && <tr><td>反向 {dstName} → {srcName}</td><td className={cn('whitespace-nowrap font-mono text-xs', isBad(rev) && 'text-danger')}>{ms(rev.avgdelay)} ms / {(Number(rev.loss) || 0).toFixed(1)}%</td></tr>}
          <tr><td>{srcName} 到其他 {srcOthers.length} 个节点</td><td className={cn('whitespace-nowrap', srcBad && 'text-danger')}>{srcBad ? `${srcBad} 条异常` : '正常'}</td></tr>
          <tr><td>其他 {dstOthers.length} 个节点到 {dstName}</td><td className={cn('whitespace-nowrap', dstBad && 'text-danger')}>{dstBad ? `${dstBad} 条异常` : '正常'}</td></tr>
        </tbody>
      </table>
      <div className="flex flex-wrap gap-2">
        <Button variant="default" onClick={onMtr}>运行 MTR <Kbd className="border-white/40 bg-transparent text-white">M</Kbd></Button>
        {onMute && <Button onClick={onMute}>屏蔽 <Kbd>S</Kbd></Button>}
        <Button onClick={onFull}>完整曲线 <Kbd>F</Kbd></Button>
      </div>
    </aside>
  );
}
