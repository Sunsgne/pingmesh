import { useCallback, useEffect, useMemo, useState } from 'react';
import { useMediaQuery } from '@mui/material';
import { ListFilter, RefreshCw, Search } from 'lucide-react';
import { Button } from '../components/shadcn/button';
import { Card, Dot, Kpis, Segmented, Tag } from '../components/shadcn/primitives';
import { PingCard, usePingSeries } from '../components/PingCard';
import { Badge } from '../components/ui';
import { Sparkline } from '../components/Sparkline';
import { TopbarTime, useTimeWindow } from '../components/TimeFilter';
import PingChartDialog from '../components/PingChartDialog';
import { asnLookup, asnShort, delayLevel, delayRisePct, fmtBeijing, fmtMs, getJSON, loadPref, meshQueryString, nodeBase, nodeName, savePref, sourceNodes } from '../api';
import { useApp } from '../boot';
import { lastedText, plainEvidence, useOpenEvents } from '../lib/faults';
import { sortByRegion } from '../lib/regions';
import { cityOf, cn } from '../lib/utils';

export default function Overview({ config: rootCfg }) {
  const { navigate } = useApp();
  const tw = useTimeWindow('index-time', 120);
  const nodes = useMemo(() => sortByRegion(sourceNodes(rootCfg), (n) => n.Name || n.Addr), [rootCfg]);
  const phone = useMediaQuery('(max-width:700px)');
  const [tools, setTools] = useState(false); // 手机上筛选工具默认收起
  // ?agent=&target=&view= 由 ⌘K 面板带入
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const [agent, setAgent] = useState(() => (nodes.some((n) => n.Addr === params.get('agent')) ? params.get('agent') : rootCfg.Addr));
  const [view, setView] = useState(() => (params.get('view') === 'cards' || loadPref('sp-home-layout', 'list') === 'cards' ? 'cards' : 'list'));
  const changeView = (v) => { setView(v); savePref('sp-home-layout', v); };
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
    if (!matrix || !matrix.rows) return { links: '-', avg: '-', loss: '-', bad: '-', online: nodes.length, topBad: [] };
    let links = 0; let sum = 0; let lossSum = 0; let bad = 0;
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
        lossSum += c.loss || 0;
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
      loss: links > 0 ? `${(lossSum / links).toFixed(2)}%` : '-',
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
  const nodeFaults = suspects.filter((s) => s.kind.startsWith('node_'));
  const pickAgent = (addr) => setAgent(addr);
  const rows = targets.map((t) => ({
    t, name: nodeName(rootCfg, t), cell: currentCells[t], apiurl: base ? `${base}/api/ping.json?ip=${t}` : `/api/ping.json?ip=${t}`,
  }));

  return (
    <div className="flex flex-col gap-3.5">
      <TopbarTime tw={tw}>
          <Button size="icon" className="size-[30px] max-[900px]:size-9" onClick={manualRefresh} aria-label="刷新" title="刷新"><RefreshCw className={loading ? 'animate-spin' : ''} /></Button>
      </TopbarTime>

      {phone ? (
        <Card>
          <div className="px-4 pb-3.5 pt-4">
            <div className="text-[13px] text-secondary">链路健康</div>
            <div className="mt-0.5 text-[34px] font-semibold leading-tight tracking-tight tabular-nums">
              {fleet.links === '-' ? '-' : fleet.links - fleet.bad}<span className="text-xl font-medium text-muted"> / {fleet.links}</span>
            </div>
            <div className={cn('text-[13px]', fleet.bad > 0 ? 'text-danger' : 'text-secondary')}>{fleet.links === '-' ? '正在获取' : fleet.bad > 0 ? `${fleet.bad} 条异常` : '全部正常'}</div>
          </div>
          <div className="grid grid-cols-3 border-t border-line px-4 py-3">
            {[['平均延迟', fleet.avg], ['平均丢包', fleet.loss], ['在线节点', `${fleet.online} / ${nodes.length}`]].map(([k, v], i) => (
              <div key={k}><div className="text-xs text-muted">{k}</div><div className={cn('font-mono text-[13px] font-semibold tabular-nums', i === 2 && failedSet.size > 0 && 'text-danger')}>{v}</div></div>
            ))}
          </div>
        </Card>
      ) : (
        <Kpis items={[
          { label: '在线探测节点', value: fleet.online, unit: `/ ${nodes.length}`, sub: failedSet.size ? `${failedSet.size} 个无法访问` : '全部在线', tone: failedSet.size ? 'bad' : undefined },
          { label: '全网监测链路', value: fleet.links, unit: '条', sub: '单向链路' },
          { label: '全网平均延迟', value: fleet.avg === '-' ? '-' : fleet.avg.replace(' ms', ''), unit: 'ms', sub: tw.label },
          { label: '全网异常链路', value: fleet.bad, unit: '条', sub: tw.label, tone: fleet.bad > 0 ? 'bad' : undefined },
        ]} />
      )}

      {err && !matrix && (
        <Card className="flex items-center gap-3 border-danger-line px-4 py-3">
          <span className="flex-1 text-[13px] text-danger">全网数据加载失败，请稍后重试</span>
          <Button onClick={() => loadFleet(true)}>重试</Button>
        </Card>
      )}

      {phone && matrix && (nodeFaults.length > 0 || fleet.topBad.length > 0 || failedSet.size > 0) && (
        <Card>
          <div className="flex items-center gap-2 border-b border-line px-4 py-3 text-sm font-semibold">需要处理 <Tag tone="bad">{nodeFaults.length + failedSet.size + fleet.topBad.length}</Tag></div>
          {[...failedSet].map((a) => (
            <div key={a} className="flex items-center gap-2.5 border-b border-line px-4 py-3 last:border-0"><Dot tone="bad" /><span className="min-w-0 flex-1 truncate font-mono text-[13px] font-semibold">{nodeName(rootCfg, a)}</span><Tag tone="bad">无法访问</Tag></div>
          ))}
          {nodeFaults.map((s) => (
            <button key={`${s.kind}|${s.node}`} type="button" onClick={() => navigate('/pingmesh.html')} className="flex w-full gap-2.5 border-b border-line px-4 py-3 text-left last:border-0">
              <Dot tone="bad" className="mt-1.5" />
              <span className="min-w-0 flex-1"><span className="block truncate font-mono text-[13px] font-semibold">{s.node}</span><Tag tone="bad" className="mt-1.5">{s.kind_label}</Tag></span>
              <span className="self-end text-xs text-muted">影响 {s.covered} 条线路</span>
            </button>
          ))}
          {fleet.topBad.map((b) => {
            const lasted = lastedText(events, b.fromName, b.toName);
            return (
              <button key={`${b.from}|${b.to}`} type="button" onClick={() => openChartFor(b.from, b.to)} className="flex w-full gap-2.5 border-b border-line px-4 py-3 text-left last:border-0">
                <Dot tone={b.lvl >= 3 ? 'bad' : 'warn'} className="mt-1.5" />
                <span className="min-w-0 flex-1"><span className="block truncate font-mono text-[13px] font-semibold">{b.fromName} → {b.toName}</span><Tag tone={b.lvl >= 3 ? 'bad' : 'warn'} className="mt-1.5">{issueOf(b)}</Tag></span>
                {lasted && <span className="self-end text-xs text-muted">持续 {lasted}</span>}
              </button>
            );
          })}
        </Card>
      )}

      {!phone && matrix && (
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
                  <div className="mt-0.5 text-[13px] text-secondary">{plainEvidence(s)}{(() => { const t = isLink ? lastedText(events, s.node, s.peer) : ''; return t ? `，已持续 ${t}` : ''; })()}</div>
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
              <span className="text-xs text-muted">优先关注</span>
              {fleet.topBad.map((b) => (
                <button key={`${b.from}|${b.to}`} type="button" onClick={() => openChartFor(b.from, b.to)} className="rounded-[5px] outline-none focus-visible:ring-2 focus-visible:ring-primary/40">
                  <Tag tone={b.lvl >= 3 ? 'bad' : 'warn'} className="whitespace-normal py-1 text-left font-mono">{b.fromName} → {b.toName} · {issueOf(b)}</Tag>
                </button>
              ))}
            </div>
          )}
        </Card>
      )}

      <Card className="grid grid-cols-[196px_minmax(0,1fr)] overflow-hidden max-[900px]:block">
        <div className="border-r border-border bg-sidebar px-2 py-2.5 max-[900px]:hidden">
          <div className="px-2 pb-2 pt-0.5 text-xs text-muted">探测源 · 选一个节点</div>
          {nodes.map((n) => {
            const cnt = badCountOf(n.Addr);
            const warn = cnt ? 0 : countOf(n.Addr, 2);
            const down = failedSet.has(n.Addr);
            return (
              <button key={n.Addr} type="button" aria-pressed={n.Addr === agent} onClick={() => pickAgent(n.Addr)} title={n.Addr}
                className={cn('my-px flex h-8 w-full items-center gap-2 rounded-md px-2 text-left font-mono text-xs text-secondary outline-none hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-primary/40', n.Addr === agent && 'bg-accent font-semibold text-foreground')}>
                <Dot tone={down || cnt > 0 ? 'bad' : warn > 0 ? 'warn' : 'ok'} />
                <span className="min-w-0 flex-1 truncate">{n.Name}</span>
                {warn > 0 && <Tag tone="warn" className="font-sans">{warn}</Tag>}
                {cnt > 0 && <Tag tone="bad" className="font-sans">{cnt}</Tag>}
              </button>
            );
          })}
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2.5 border-b border-line px-4 py-2.5 max-[900px]:px-3">
            <div className="flex min-w-0 items-center gap-2 text-[13px] font-semibold max-[900px]:w-full max-[700px]:w-auto max-[700px]:flex-[1_1_60%]">
              <span className="shrink-0">从</span>
              <span className="truncate font-mono max-[900px]:hidden">{agentName}</span>
              <select aria-label="探测源" value={agent} onChange={(e) => pickAgent(e.target.value)} className="hidden h-9 min-w-0 flex-1 rounded-[7px] border border-border bg-card px-2 font-mono max-[900px]:block">
                {nodes.map((n) => { const c = badCountOf(n.Addr); return <option key={n.Addr} value={n.Addr}>{n.Name}{c ? `（${c} 条异常）` : ''}</option>; })}
              </select>
              <span className="shrink-0">出发</span>
            </div>
            <span className="text-xs text-muted max-[700px]:hidden">{targets.length === rawTargets.length ? `${rawTargets.length} 个目标` : `显示 ${targets.length} / ${rawTargets.length} 个目标`}</span>
            <div className="flex-1 max-[900px]:hidden" />
            {phone && <Button aria-expanded={tools} onClick={() => setTools((v) => !v)}><ListFilter />筛选{(kw || badOnly || view === 'cards') && <Dot />}</Button>}
            {(!phone || tools) && <>
            <label className="flex h-[30px] w-44 items-center gap-2 rounded-[7px] border border-border bg-card px-2 focus-within:ring-2 focus-within:ring-primary/40 max-[900px]:h-9 max-[900px]:flex-1">
              <Search className="size-3.5 shrink-0 text-muted" />
              <input value={kw} onChange={(e) => setKw(e.target.value)} placeholder="搜索目标名 / IP" className="min-w-0 flex-1 bg-transparent text-[13px] outline-none! placeholder:text-muted" />
            </label>
            <Button aria-pressed={badOnly} onClick={() => setBadOnly((v) => !v)} className={badOnly ? 'border-danger-line bg-danger-soft text-danger hover:bg-danger-soft' : ''}>只看异常</Button>
            <select aria-label="排序" value={sortBy} onChange={(e) => setSortBy(e.target.value)} className="h-[30px] rounded-[7px] border border-border bg-card px-2 text-[13px] font-medium shadow-card max-[900px]:h-9">
              <option value="anomaly">异常优先</option>
              <option value="delay">延迟从高到低</option>
              <option value="default">配置顺序</option>
            </select>
            <Segmented label="显示方式" value={view} onChange={changeView} options={[{ v: 'list', label: '列表' }, { v: 'cards', label: '曲线卡片' }]} />
            </>}
          </div>
          {rows.length === 0 && (
            <p className="px-4 py-12 text-center text-[13px] text-muted">
              {rawTargets.length === 0 ? '当前节点没有配置监测目标，请到「系统配置 - 节点管理」中添加' : badOnly && !kw ? `${agentName} 在当前时间范围内没有异常链路` : '没有匹配的目标节点'}
            </p>
          )}
          {rows.length > 0 && view === 'list' && (
            <div>
              <div className={cn(GRID, 'h-9 border-b border-line text-xs text-muted max-[700px]:hidden')}>
                <span>目标节点</span><span className="max-[1180px]:hidden">地区</span>
                <span className="flex justify-between tabular-nums" title={tw.label}>{axisTimes(tw.range).map((t, i) => <span key={i} className={i === 1 ? 'max-[1180px]:hidden' : ''}>{t}</span>)}</span>
                <span className="text-right">平均延迟</span><span className="text-right max-[1180px]:hidden">最大</span><span className="text-right max-[1180px]:hidden">抖动</span><span className="text-right">较基线</span><span className="text-right">平均丢包</span>
              </div>
              {rows.map((r) => <LinkRow key={`${agent}|${r.t}`} {...r} range={tw.range} onOpen={() => openChartFor(agent, r.t)} />)}
            </div>
          )}
          {rows.length > 0 && view === 'cards' && (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,290px),1fr))] gap-3 p-4 max-[900px]:p-3">
              {rows.map((r) => {
                const v = cellView(r.cell);
                return (
                  <PingCard key={`${agent}|${r.t}`} title={r.name} target={r.t} apiurl={r.apiurl} range={tw.range} place={cityOf(r.name)} alarm={v.lvl >= 3} onOpen={() => openChartFor(agent, r.t)}
                    extra={v.rise !== '-' && <Badge tone={v.riseBad ? 'yellow' : 'gray'}>较基线 {v.rise}</Badge>} />
                );
              })}
            </div>
          )}
        </div>
      </Card>
      <PingChartDialog chart={chart} onClose={() => setChart(null)} />
    </div>
  );
}

const GRID = 'grid w-full grid-cols-[minmax(150px,1fr)_60px_minmax(120px,2.2fr)_80px_80px_64px_60px_60px] items-center gap-3 px-4 max-[1180px]:grid-cols-[minmax(130px,1fr)_minmax(80px,1.6fr)_76px_52px_52px] max-[700px]:grid-cols-[minmax(0,1fr)_84px_auto]';

// 曲线列的起、中、止时刻; 跨天时带日期
function axisTimes({ start, end }) {
  const ms = (x) => new Date(`${x.replace(' ', 'T')}:00+08:00`).getTime();
  const [a, b] = [ms(start.substring(0, 16)), ms(end.substring(0, 16))];
  return [a, (a + b) / 2, b].map((t) => fmtBeijing(new Date(t)).substring(b - a > 864e5 ? 5 : 11, 16));
}

const msText = (v) => { const d = Number(v) || 0; return d > 0 ? `${d < 10 ? d.toFixed(2) : d.toFixed(1)} ms` : '-'; };

function cellView(cell) {
  if (!cell || !cell.points) return { lvl: 0, tone: 'neutral', delay: '-', max: '-', jitter: '-', loss: '-', rise: '-' };
  const lvl = delayLevel(cell.avgdelay, cell.loss, cell.baseline);
  const rise = delayRisePct(cell.avgdelay, cell.baseline);
  return {
    lvl, tone: lvl >= 3 ? 'bad' : lvl >= 2 ? 'warn' : 'ok',
    delay: msText(cell.avgdelay), max: msText(cell.maxdelay), jitter: msText(cell.jitter),
    loss: `${(Number(cell.loss) || 0).toFixed(1)}%`,
    rise: rise == null ? '-' : `${rise >= 0 ? '+' : ''}${rise.toFixed(1)}%`,
    riseBad: rise != null && rise >= 10, lossBad: cell.loss >= 5, lossSome: cell.loss > 0,
  };
}

function LinkRow({ t, name, cell, apiurl, range, onOpen }) {
  const { data, failed } = usePingSeries(apiurl, range);
  const [asn, setAsn] = useState(null);
  useEffect(() => {
    let alive = true;
    asnLookup(t).then((info) => alive && setAsn(info));
    return () => { alive = false; };
  }, [t]);
  const v = cellView(cell);
  const num = 'text-right font-mono text-xs tabular-nums';
  const loss = cn('text-muted', v.lossSome && 'text-warn', v.lossBad && 'font-semibold text-danger');
  return (
    <button type="button" onClick={onOpen}
      className={cn(GRID, 'h-12 border-b border-line text-left text-[13px] outline-none last:border-0 hover:bg-accent/60 focus-visible:bg-accent max-[700px]:h-[58px]', v.lvl >= 3 && 'bg-danger-soft hover:bg-danger-soft')}>
      <span className="min-w-0">
        <span className="flex min-w-0 items-center gap-2"><Dot tone={v.tone} /><span className="truncate font-mono text-xs font-semibold">{name}</span><span className="text-xs text-muted min-[1181px]:hidden">{cityOf(name)}</span></span>
        <span className="block truncate pl-[15px] text-[11px] text-muted">{t}{asn && asn.asn ? ` · ${asnShort(asn)}` : ''}</span>
      </span>
      <span className="truncate text-secondary max-[1180px]:hidden">{cityOf(name)}</span>
      <Sparkline data={data} failed={failed} area className="h-9" />
      <span className={cn(num, 'font-semibold')}>{v.delay}<span className={cn('block font-normal min-[701px]:hidden', loss)}>丢包 {v.loss}</span></span>
      <span className={cn(num, 'text-secondary max-[1180px]:hidden')}>{v.max}</span>
      <span className={cn(num, 'text-secondary max-[1180px]:hidden')}>{v.jitter}</span>
      <span className={cn(num, 'text-muted max-[700px]:hidden', v.riseBad && 'font-semibold text-warn')}>{v.rise}</span>
      <span className={cn(num, 'max-[700px]:hidden', loss)}>{v.loss}</span>
    </button>
  );
}
