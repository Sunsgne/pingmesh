import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, Search } from 'lucide-react';
import { Button } from '../components/shadcn/button';
import { Box } from '@mui/material';
import { Card, Dot, Kpis, Segmented, Tag } from '../components/shadcn/primitives';
import { PingCard, cardGrid, usePingSeries } from '../components/PingCard';
import { Badge } from '../components/ui';
import { Sparkline } from '../components/Sparkline';
import { TopbarTime, useTimeWindow } from '../components/TimeFilter';
import PingChartDialog from '../components/PingChartDialog';
import { delayLevel, delayRisePct, fmtMs, getJSON, loadPref, meshQueryString, nodeBase, nodeName, savePref, sourceNodes } from '../api';
import { useApp } from '../boot';
import { lastedText, useOpenEvents } from '../lib/faults';
import { sortByRegion } from '../lib/regions';
import { cityOf, cn } from '../lib/utils';

export default function Overview({ config: rootCfg }) {
  const { navigate } = useApp();
  const tw = useTimeWindow('index-time', 120);
  const nodes = useMemo(() => sortByRegion(sourceNodes(rootCfg), (n) => n.Name || n.Addr), [rootCfg]);


  // ?agent=&target=&view= 由 ⌘K 面板带入
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const [agent, setAgent] = useState(() => (nodes.some((n) => n.Addr === params.get('agent')) ? params.get('agent') : rootCfg.Addr));
  const [view, setView] = useState(() => (params.get('view') !== 'cards' && loadPref('sp-home-view', 'cards') === 'list' ? 'list' : 'cards'));
  const changeView = (v) => { setView(v); savePref('sp-home-view', v); };
  const [matrix, setMatrix] = useState(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState(false);
  const [badOnly, setBadOnly] = useState(false);
  const [sortBy, setSortBy] = useState('anomaly'); // 'anomaly' | 'delay' | 'default'
  const [kw, setKw] = useState('');
  const [chart, setChart] = useState(null);

  const base = nodeBase(rootCfg, agent);
  // 集群全网已同步 Network 配置，切节点 0 延迟直接读取本地副本，无需多余拉取远端 /api/config.json
  const agentMember = (rootCfg.Network || {})[agent] || { Addr: agent, Name: nodeName(rootCfg, agent), Ping: [] };
  const agentName = agentMember.Name || nodeName(rootCfg, agent);
  const rawTargets = agentMember.Ping || [];

  // 1 次 BFF 请求拿全网矩阵摘要 + 实时根因诊断，支撑真正意义上的全网总览 KPI 与异常速览
  const loadFleet = useCallback((fresh = false) => {
    const ctrl = new AbortController();
    const mins = tw.custom ? null : Math.min(tw.mins || 60, 1440);
    const qs = meshQueryString(mins, tw.custom);
    const url = '/api/mesh/matrix.json' + qs + (fresh ? (qs ? '&fresh=1' : '?fresh=1') : '');
    setLoading(true);
    getJSON(url, { timeout: 20000, signal: ctrl.signal })
      .then((res) => { if (res && res.rows) { setMatrix(res); setErr(false); } })
      .catch((e) => { if (e && e.name !== 'AbortError') setErr(true); })
      .finally(() => setLoading(false));
    return () => ctrl.abort();
  }, [tw.mins, tw.custom, tw.range.start, tw.range.end]);

  useEffect(() => loadFleet(false), [loadFleet]);

  // 预设时间窗按配置周期自动推进(后台暂停)
  useEffect(() => {
    const ms = Math.max(1, (rootCfg.Base && rootCfg.Base.Refresh) || 1) * 60 * 1000;
    const t = setInterval(() => {
      if (!document.hidden && !tw.custom) tw.refresh();
    }, ms);
    return () => clearInterval(t);
  }, [rootCfg.Base, tw.custom, tw.refresh]);

  // 全网汇总 KPI + Top 异常链路
  const fleet = useMemo(() => {
    if (!matrix || !matrix.rows) return { links: '-', avg: '-', bad: '-', online: nodes.length, topBad: [] };
    let links = 0; let sum = 0; let bad = 0;
    const badList = [];
    const failedSet = new Set(matrix.failed || []);
    for (const s of nodes) {
      const row = matrix.rows[s.Addr];
      if (!row || !row.cells) continue;
      const mon = new Set(s.Ping || []);
      for (const [t, c] of Object.entries(row.cells)) {
        if (t === s.Addr || !c || c.points === 0 || (mon.size > 0 && !mon.has(t))) continue;
        links++;
        sum += c.avgdelay || 0;
        const lvl = delayLevel(c.avgdelay, c.loss, c.baseline);
        if (lvl >= 3) bad++;
        if (lvl >= 2) {
          badList.push({
            from: s.Addr, fromName: s.Name, to: t, toName: nodeName(rootCfg, t),
            delay: c.avgdelay || 0, loss: c.loss || 0, rise: delayRisePct(c.avgdelay, c.baseline), lvl,
          });
        }
      }
    }
    badList.sort((a, b) => (b.lvl >= 3) - (a.lvl >= 3) || (b.loss - a.loss) || (b.delay - a.delay));
    return {
      links,
      avg: links > 0 ? fmtMs(sum / links) + ' ms' : '-',
      bad,
      online: Math.max(0, nodes.length - failedSet.size),
      failed: matrix.failed || [],
      topBad: badList.slice(0, 6),
      diag: matrix.diagnosis || null,
    };
  }, [matrix, nodes, rootCfg]);

  const currentCells = (matrix && matrix.rows && matrix.rows[agent] && matrix.rows[agent].cells) || {};

  // 对当前节点的正向目标列表执行过滤 + 排序
  const targets = useMemo(() => {
    const q = kw.trim().toLowerCase();
    let list = rawTargets.filter((t) => {
      if (q && !(nodeName(rootCfg, t) + ' ' + t).toLowerCase().includes(q)) return false;
      if (badOnly) {
        const c = currentCells[t];
        if (!c || c.points === 0) return false;
        return delayLevel(c.avgdelay, c.loss, c.baseline) >= 3;
      }
      return true;
    });
    if (sortBy === 'anomaly') {
      list = [...list].sort((a, b) => {
        const ca = currentCells[a]; const cb = currentCells[b];
        const la = ca ? delayLevel(ca.avgdelay, ca.loss, ca.baseline) : -1;
        const lb = cb ? delayLevel(cb.avgdelay, cb.loss, cb.baseline) : -1;
        if (lb !== la) return lb - la;
        return ((cb && cb.loss) || 0) - ((ca && ca.loss) || 0) || ((cb && cb.avgdelay) || 0) - ((ca && ca.avgdelay) || 0);
      });
    } else if (sortBy === 'delay') {
      list = [...list].sort((a, b) => (((currentCells[b] && currentCells[b].avgdelay) || 0) - ((currentCells[a] && currentCells[a].avgdelay) || 0)));
    }
    return list;
  }, [rawTargets, kw, badOnly, sortBy, currentCells, rootCfg]);

  const openChartFor = (srcAddr, dstAddr) => {
    const sName = nodeName(rootCfg, srcAddr);
    const dName = nodeName(rootCfg, dstAddr);
    const sBase = nodeBase(rootCfg, srcAddr);
    const apiurl = sBase ? `${sBase}/api/ping.json?ip=${dstAddr}` : `/api/ping.json?ip=${dstAddr}`;
    const dstMember = (rootCfg.Network || {})[dstAddr];
    const hasRev = !!(dstMember && dstMember.Pingmesh && Array.isArray(dstMember.Ping) && dstMember.Ping.includes(srcAddr));
    const dBase = nodeBase(rootCfg, dstAddr);
    const reverseUrl = hasRev ? (dBase ? `${dBase}/api/ping.json?ip=${srcAddr}` : `/api/ping.json?ip=${srcAddr}`) : '';
    const diagUrl = sBase ? `${sBase}/api/alertdiag.json?target=${encodeURIComponent(dstAddr)}` : `/api/alertdiag.json?target=${encodeURIComponent(dstAddr)}`;
    setChart({
      title: `${sName} → ${dName} (${dstAddr})`,
      apiurl,
      reverseUrl,
      reverseTitle: `${dName} → ${sName} (${srcAddr})`,
      diagUrl,
      start: tw.range.start,
      end: tw.range.end,
    });
  };

  useEffect(() => {
    const t = params.get('target');
    if (t && rawTargets.includes(t)) openChartFor(agent, t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const manualRefresh = useCallback(() => {
    tw.refresh();
    loadFleet(true);
  }, [tw, loadFleet]);

  const hasFleetAlert = (fleet.bad > 0) || ((fleet.failed || []).length > 0) || (fleet.diag && fleet.diag.bad_cells > 0);
  const suspects = (fleet.diag && fleet.diag.suspects) || [];
  const events = useOpenEvents(matrix);
  const countOf = (addr, min) => {
    const row = matrix && matrix.rows && matrix.rows[addr];
    if (!row || !row.cells) return 0;
    return Object.entries(row.cells).filter(([t, c]) => t !== addr && c && c.points > 0 && delayLevel(c.avgdelay, c.loss, c.baseline) >= min).length;
  };
  const badCountOf = (addr) => countOf(addr, 3);
  const issueOf = (b) => `${fmtMs(b.delay)} ms${b.rise != null && b.rise >= 10 ? `（+${b.rise.toFixed(0)}%）` : ''} / 丢包 ${b.loss.toFixed(1)}%`;
  const failedSet = new Set(fleet.failed || []);
  const pickAgent = (addr) => setAgent(addr);
  const rows = targets.map((t) => ({
    t, name: nodeName(rootCfg, t), cell: currentCells[t], apiurl: base ? `${base}/api/ping.json?ip=${t}` : `/api/ping.json?ip=${t}`,
  }));

  return (
    <div className="flex flex-col gap-3.5">
      <TopbarTime tw={tw}>
        <Button size="icon" className="size-[30px] max-[900px]:size-9" onClick={manualRefresh} aria-label="刷新" title="刷新"><RefreshCw className={loading ? 'animate-spin' : ''} /></Button>
      </TopbarTime>

      <Kpis items={[
        { label: '在线探测节点', value: fleet.online, unit: `/ ${nodes.length}`, sub: failedSet.size ? `${failedSet.size} 个无法访问` : '全部在线', tone: failedSet.size ? 'bad' : undefined },
        { label: '全网监测链路', value: fleet.links, unit: '条', sub: '单向链路' },
        { label: '全网平均延迟', value: fleet.avg === '-' ? '-' : fleet.avg.replace(' ms', ''), unit: 'ms', sub: tw.label },
        { label: '全网异常链路', value: fleet.bad, unit: '条', sub: tw.label, tone: fleet.bad > 0 ? 'bad' : undefined },
      ]} />

      {err && !matrix && (
        <Card className="flex items-center gap-3 border-danger-line px-4 py-3">
          <span className="flex-1 text-[13px] text-danger">全网数据加载失败，请稍后重试</span>
          <Button onClick={() => loadFleet(true)}>重试</Button>
        </Card>
      )}

      {matrix && (
        <Card className={hasFleetAlert ? 'border-danger-line' : ''}>
          {hasFleetAlert && suspects.length > 0 ? suspects.slice(0, 4).map((s, i) => {
            const isLink = !s.kind.startsWith('node_');
            return (
              <div key={`${s.kind}|${s.node}|${s.peer || ''}|${i}`} className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-3 last:border-0">
                <Dot tone="bad" />
                <div className="min-w-0 flex-1 basis-64">
                  <div className="text-[13px]">
                    <b className="font-semibold">故障定位：<span className="font-mono">{isLink ? `${s.node} ${s.kind === 'link_bi' ? '↔' : '→'} ${s.peer}` : s.node}</span> {s.kind_label}</b>
                    <span className="ml-2 text-xs text-muted">置信度 {s.confidence}%</span>
                  </div>
                  <div className="mt-0.5 text-[13px] text-secondary">{s.evidence}{(() => { const t = isLink ? lastedText(events, s.node, s.peer) : ''; return t ? `，已持续 ${t}` : ''; })()}</div>
                </div>
                <Button onClick={() => navigate('/pingmesh.html')}>打开矩阵定位</Button>
                {isLink && s.ip && s.peer_ip && <Button variant="default" onClick={() => navigate(`/tools.html?type=mtr&from=${encodeURIComponent(s.ip)}&target=${encodeURIComponent(s.peer_ip)}`)}>运行 MTR</Button>}
              </div>
            );
          }) : (
            <div className="flex items-center gap-3 px-4 py-3">
              <Dot tone={hasFleetAlert ? 'bad' : 'ok'} />
              <span className="min-w-0 flex-1 text-[13px]">
                {hasFleetAlert
                  ? (fleet.bad > 0 ? `检测到 ${fleet.bad} 条异常链路` : `${failedSet.size} 个探测节点无法访问：${[...failedSet].map((a) => nodeName(rootCfg, a)).join('、')}`)
                  : `全网正常，${fleet.links} 条链路没有异常`}
              </span>
              <Button onClick={() => navigate('/pingmesh.html')}>打开矩阵</Button>
            </div>
          )}
          {fleet.topBad.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-2.5">
              <span className="text-xs text-muted">优先关注（点击看曲线）</span>
              {fleet.topBad.map((b) => (
                <button key={`${b.from}|${b.to}`} type="button" onClick={() => openChartFor(b.from, b.to)} className="rounded-[5px] outline-none focus-visible:ring-2 focus-visible:ring-primary/40">
                  <Tag tone={b.lvl >= 3 ? 'bad' : 'warn'} className="whitespace-normal py-1 text-left font-mono">{b.fromName} → {b.toName} · {issueOf(b)}</Tag>
                </button>
              ))}
            </div>
          )}
        </Card>
      )}

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b border-line px-4 py-3 max-[900px]:px-3">
          <h2 className="text-sm font-semibold">正向 Ping 监控</h2>
          <span className="text-xs text-muted">点卡片看大图、正反向对照和报警规则</span>
          <span className="ml-auto text-xs tabular-nums text-muted max-[900px]:ml-0">{tw.range.start} ~ {tw.range.end}（北京时间）</span>
        </div>
        <div role="group" aria-label="探测源" className="flex flex-wrap gap-2 px-4 pt-3.5 max-[900px]:gap-1.5 max-[900px]:px-3">
          {nodes.map((n) => {
            const cnt = badCountOf(n.Addr);
            const warn = cnt ? 0 : countOf(n.Addr, 2);
            const on = n.Addr === agent;
            const down = failedSet.has(n.Addr);
            return (
              <button key={n.Addr} type="button" aria-pressed={on} onClick={() => pickAgent(n.Addr)} title={`${n.Addr}${down ? ' · 无法访问' : ''}`}
                className={cn('inline-flex h-[30px] items-center gap-1.5 rounded-full border px-3 font-mono text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/40',
                  on ? 'border-primary bg-primary font-semibold text-white'
                    : down || cnt > 0 ? 'border-danger-line bg-danger-soft font-semibold text-danger'
                      : warn > 0 ? 'border-warn-dot/40 bg-warn-soft text-warn' : 'border-border bg-card text-secondary hover:border-primary hover:text-primary')}>
                {n.Name}{cnt + warn > 0 && <span>({cnt + warn})</span>}
              </button>
            );
          })}
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2.5 px-4 py-3.5 max-[900px]:px-3">
            <Button aria-pressed={badOnly} onClick={() => setBadOnly((v) => !v)} className={badOnly ? 'border-danger-line bg-danger-soft text-danger hover:bg-danger-soft' : ''}>只看异常</Button>
            <Segmented label="排序" value={sortBy} onChange={setSortBy} options={[{ v: 'anomaly', label: '异常优先' }, { v: 'delay', label: '延迟降序' }, { v: 'default', label: '配置顺序' }]} />
            <label className="flex h-[30px] w-44 items-center gap-2 rounded-[7px] border border-border bg-card px-2 focus-within:ring-2 focus-within:ring-primary/40 max-[900px]:h-9 max-[900px]:flex-1">
              <Search className="size-3.5 shrink-0 text-muted" />
              <input value={kw} onChange={(e) => setKw(e.target.value)} placeholder="搜索目标名 / IP" className="min-w-0 flex-1 bg-transparent text-[13px] outline-none! placeholder:text-muted" />
            </label>
            <span className="ml-auto text-xs text-muted">{agentName} · 显示 {targets.length} / {rawTargets.length} 个目标</span>
            <Segmented label="显示方式" value={view} onChange={changeView} options={[{ v: 'cards', label: '曲线卡片' }, { v: 'list', label: '列表' }]} />
          </div>
          {rows.length === 0 && (
            <p className="px-4 py-12 text-center text-[13px] text-muted">
              {rawTargets.length === 0 ? '当前节点没有配置监测目标，请到「系统配置 - 节点管理」中添加' : badOnly && !kw ? `${agentName} 在当前时间范围内没有异常链路` : '没有匹配的目标节点'}
            </p>
          )}
          {rows.length > 0 && view === 'list' && (
            <div className="border-t border-line">
              <div className={cn(GRID, 'h-9 border-b border-line text-xs text-muted max-[700px]:hidden')}>
                <span>目标节点</span><span className="max-[700px]:hidden">地区</span><span>{tw.label}</span>
                <span className="text-right">平均延迟</span><span className="text-right max-[700px]:hidden">较基线</span><span className="text-right">平均丢包</span>
              </div>
              {rows.map((r) => <LinkRow key={`${agent}|${r.t}`} {...r} range={tw.range} onOpen={() => openChartFor(agent, r.t)} />)}
            </div>
          )}
          {rows.length > 0 && view === 'cards' && (
            <Box sx={{ ...cardGrid, px: { xs: 1.5, md: 2 }, pb: 2 }}>
              {rows.map((r) => {
                const v = cellView(r.cell);
                return (
                  <PingCard key={`${agent}|${r.t}`} title={`${agentName} → ${r.name}`} target={r.t} apiurl={r.apiurl} range={tw.range} alarm={v.lvl >= 3} onOpen={() => openChartFor(agent, r.t)}
                    place={cityOf(r.name)} extra={v.rise !== '-' && <Badge tone={v.riseBad ? 'yellow' : 'gray'}>较基线 {v.rise}</Badge>} />
                );
              })}
            </Box>
          )}
        </div>
      </Card>
      <PingChartDialog chart={chart} onClose={() => setChart(null)} />
    </div>
  );
}

const GRID = 'grid w-full grid-cols-[minmax(132px,1.1fr)_76px_minmax(120px,2fr)_84px_70px_70px] items-center gap-3 px-4 max-[700px]:grid-cols-[minmax(0,1fr)_auto] max-[700px]:gap-2 max-[700px]:px-4';

function cellView(cell) {
  if (!cell || !cell.points) return { lvl: 0, tone: 'neutral', delay: '-', loss: '-', rise: '-' };
  const lvl = delayLevel(cell.avgdelay, cell.loss, cell.baseline);
  const rise = delayRisePct(cell.avgdelay, cell.baseline);
  const d = Number(cell.avgdelay) || 0;
  return {
    lvl, tone: lvl >= 3 ? 'bad' : lvl >= 2 ? 'warn' : 'ok',
    delay: `${d < 10 ? d.toFixed(2) : d.toFixed(1)} ms`,
    loss: `${(Number(cell.loss) || 0).toFixed(1)}%`,
    rise: rise == null ? '-' : `${rise >= 0 ? '+' : ''}${rise.toFixed(1)}%`,
    riseBad: rise != null && rise >= 10, lossBad: cell.loss >= 5, lossSome: cell.loss > 0,
  };
}

function LinkRow({ t, name, cell, apiurl, range, onOpen }) {
  const { data, failed } = usePingSeries(apiurl, range);
  const v = cellView(cell);
  return (
    <button type="button" onClick={onOpen} title={t}
      className={cn(GRID, 'h-9 border-b border-line text-left text-[13px] max-[700px]:h-[46px] outline-none last:border-0 hover:bg-accent/60 focus-visible:bg-accent', v.lvl >= 3 && 'bg-danger-soft hover:bg-danger-soft')}>
      <span className="flex min-w-0 items-center gap-2"><Dot tone={v.tone} /><span className="truncate font-mono text-xs font-semibold max-[700px]:text-[13px]">{name}</span><span className="text-xs text-muted min-[701px]:hidden">{cityOf(name)}</span></span>
      <span className="truncate text-secondary max-[700px]:hidden">{cityOf(name)}</span>
      <Sparkline data={data} failed={failed} className="max-[700px]:hidden" />
      <span className="text-right font-mono text-xs tabular-nums max-[700px]:text-[13px]">{v.lossBad && <Tag tone="bad" className="mr-2 font-sans min-[701px]:hidden">丢包 {v.loss}</Tag>}{v.delay}</span>
      <span className={cn('text-right font-mono text-xs tabular-nums text-muted max-[700px]:hidden', v.riseBad && 'font-semibold text-warn')}>{v.rise}</span>
      <span className={cn('text-right font-mono text-xs tabular-nums text-muted max-[700px]:hidden', v.lossSome && 'text-warn', v.lossBad && 'font-semibold text-danger')}>{v.loss}</span>
    </button>
  );
}
