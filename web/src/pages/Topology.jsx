import { useEffect, useMemo, useRef, useState } from 'react';
import { Autocomplete, Popover, TextField, useMediaQuery } from '@mui/material';
import { ListFilter, X } from 'lucide-react';
import { EmptyState } from '../components/ui';
import { Button } from '../components/shadcn/button';
import { Dot, Tag } from '../components/shadcn/primitives';
import { TopbarTime, useTimeWindow } from '../components/TimeFilter';
import { getJSON, proxyTopologyUrl, rangeQueryString, runPool } from '../api';
import { useApp } from '../boot';
import { lastedText, plainEvidence, useOpenEvents } from '../lib/faults';
import { cityOf, cn } from '../lib/utils';
import { applyStatus, buildModel } from './topology/graph';
import TopoCanvas from './topology/TopoCanvas';
import DiagDialog from './topology/DiagDialog';

const STATE_KEY = 'sp-topo-state';

function initialState(model) {
  let state = null;
  try { state = JSON.parse(sessionStorage.getItem(STATE_KEY) || 'null'); } catch (e) { /* ignore */ }
  if (!state || typeof state !== 'object') {
    // 首次进入: 节点很多且有分组时默认聚合总览, 否则平铺全部
    state = { view: (model.count > 40 && model.groupNames.length >= 2) ? 'group' : 'all', group: '', qAddr: '', badOnly: false };
  }
  state = { view: state.view, group: state.group || '', qAddr: state.qAddr || '', badOnly: !!state.badOnly };
  if (model.groupNames.length < 2 && state.view === 'group') state.view = 'all';
  if (state.qAddr && !model.nodes[state.qAddr]) state.qAddr = '';
  if (state.group && model.groupNames.indexOf(state.group) < 0) state.group = '';
  return state;
}

function persistState(s) {
  try {
    sessionStorage.setItem(STATE_KEY, JSON.stringify({ view: s.view, group: s.group, qAddr: s.qAddr || '', badOnly: !!s.badOnly }));
  } catch (e) { /* ignore */ }
}

function stopAlarm() {
  if (window.__alertAudio) {
    window.__alertAudio.pause();
    window.__alertAudio = null;
  }
}

function startAlarm(src) {
  // 柔和双音提示, 降低音量避免刺耳
  const a = new Audio(src);
  a.loop = true; a.volume = 0.35;
  const p = a.play();
  if (p && p.catch) {
    p.catch(() => {
      // 浏览器自动播放策略: 等待首次交互后再播放
      const resume = () => {
        document.removeEventListener('click', resume);
        document.removeEventListener('keydown', resume);
        if (window.__alertAudio) window.__alertAudio.play().catch(() => {});
      };
      document.addEventListener('click', resume);
      document.addEventListener('keydown', resume);
    });
  }
  window.__alertAudio = a;
}

export default function Topology({ config: cfg }) {
  const topoCfg = useMemo(() => cfg.Topology || {}, [cfg]);
  const tw = useTimeWindow('topo-time', 120);
  const model = useMemo(() => buildModel(cfg), [cfg]);
  const empty = model.count === 0;
  const [state, setState] = useState(() => initialState(model));
  const [status, setStatus] = useState({});
  const [linkMetrics, setLinkMetrics] = useState(null);
  const [topoDiag, setTopoDiag] = useState(null);
  const [sound, setSound] = useState(true);
  const soundRef = useRef(sound);
  soundRef.current = sound;
  const [diag, setDiag] = useState(null);

  const { navigate } = useApp();
  const sources = useMemo(() => Object.keys(model.nodes).filter((a) => model.nodes[a].source), [model]);

  const update = (patch) => {
    setState((s) => {
      const next = { ...s, ...patch };
      persistState(next);
      return next;
    });
  };

  /* ----- 探测节点状态: 优先走单一 BFF /api/mesh/topology.json（实时模式零扇出复用主节点缓存），失败再降级逐节点拉取 ----- */
  useEffect(() => {
    if (empty) return undefined;
    const ctrl = new AbortController();
    let alive = true;
    const init = {};
    sources.forEach((a) => { init[a] = { st: 'pending' }; });
    setStatus(init);
    const range = tw.range;
    const isCustomOrHistory = !!tw.custom;
    const qs = isCustomOrHistory ? rangeQueryString(range) : '';
    const timeout = Math.max(((cfg.Base || {}).Timeout || 5) * 1000, 12000);

    (async () => {
      try {
        const res = await getJSON('/api/mesh/topology.json' + qs, { timeout, signal: ctrl.signal });
        if (!alive || ctrl.signal.aborted) return;
        if (res && res.links) {
          const failedSet = new Set(res.failed || []);
          const next = {};
          sources.forEach((a) => {
            if (failedSet.has(a)) next[a] = { st: 'fail' };
            else if (res.links[a]) next[a] = { st: 'ok', data: res.links[a] };
            else next[a] = { st: 'fail' };
          });
          setStatus(next);
          setLinkMetrics(res.metrics || null);
          if (res.diagnosis) setTopoDiag(res.diagnosis);
          return;
        }
      } catch (e) {
        if (!alive || (e && e.name === 'AbortError' && ctrl.signal.aborted)) return;
      }

      // 降级路径（兼容旧版本后端）: 逐节点接口不含延迟, 清掉上一次的数值以免与新状态对不上
      setLinkMetrics(null);
      runPool(sources, 6, async (addr) => {
        const url = addr === cfg.Addr ? '/api/topology.json' + rangeQueryString(range) : proxyTopologyUrl(addr, cfg.Port, range);
        try {
          const data = await getJSON(url, { timeout, signal: ctrl.signal });
          if (alive) setStatus((s) => ({ ...s, [addr]: { st: 'ok', data } }));
        } catch (e) {
          if (!alive || (e && e.name === 'AbortError' && ctrl.signal.aborted)) return;
          setStatus((s) => ({ ...s, [addr]: { st: 'fail' } }));
        }
      }, { signal: ctrl.signal });
    })();
    return () => { alive = false; ctrl.abort(); };
  }, [tw.range, tw.custom, sources]); // eslint-disable-line react-hooks/exhaustive-deps

  // 自动刷新链路状态(只重新拉数据, 不整页重载, 诊断弹窗和筛选保持不变)
  useEffect(() => {
    if (empty) return undefined;
    const t = setInterval(() => {
      if (!document.hidden) tw.refresh();
    }, ((cfg.Base || {}).Refresh || 1) * 60 * 1000);
    return () => clearInterval(t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const st = useMemo(() => applyStatus(model, status), [model, status]);

  useEffect(() => {
    if (empty) return;
    const list = Object.values(status);
    const settled = list.length > 0 && list.every((x) => x.st !== 'pending');
    if (!st.hasAlert && settled) stopAlarm();
    if (st.hasAlert && soundRef.current && !window.__alertAudio) startAlarm(topoCfg.Tsound || '/alert-soft.wav');
  }, [st.hasAlert, status]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => stopAlarm, []);

  const onSound = (e) => {
    setSound(e.target.checked);
    if (!e.target.checked) stopAlarm();
  };

  const narrow = useMediaQuery('(max-width:900px)');
  const rootRef = useRef(null);
  const [isFs, setIsFs] = useState(false);
  const [pop, setPop] = useState(null);
  // 默认选中当前节点; 用户点掉后不再自动选中
  const [cleared, setCleared] = useState(false);
  const events = useOpenEvents(tw.tick);
  useEffect(() => {
    const onFs = () => setIsFs(!!document.fullscreenElement && document.fullscreenElement === rootRef.current);
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);
  const toggleFs = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if (rootRef.current.requestFullscreen) rootRef.current.requestFullscreen().catch(() => {});
  };

  const grouped = state.view === 'group' && model.groupNames.length >= 2;
  const nodeOptions = useMemo(() => [''].concat(model.nodeOpts.map((o) => o.addr)), [model]);
  const failCount = sources.filter((a) => status[a] && status[a].st === 'fail').length;
  const focusAddr = grouped ? '' : state.qAddr || (cleared || !model.nodes[cfg.Addr] ? '' : cfg.Addr);
  const select = (addr) => {
    const off = !addr || addr === focusAddr;
    setCleared(off);
    update({ view: 'all', qAddr: off ? '' : addr });
  };
  const suspects = (topoDiag && topoDiag.bad_cells > 0 && topoDiag.suspects) || [];
  const filters = (state.group ? 1 : 0) + (state.badOnly ? 1 : 0) + (grouped ? 1 : 0);
  const container = isFs ? rootRef.current : undefined;

  const card = useMemo(() => {
    if (!focusAddr) return null;
    const out = Object.values(model.links).filter((l) => l.from === focusAddr);
    const m = out.map((l) => linkMetrics && linkMetrics[focusAddr] && linkMetrics[focusAddr][l.to]).filter(Boolean);
    const ds = m.filter((x) => x.d > 0);
    return {
      links: out.length,
      avg: ds.length ? `${(ds.reduce((a, x) => a + x.d, 0) / ds.length).toFixed(1)} ms` : '-',
      loss: m.length ? `${(m.reduce((a, x) => a + (x.l || 0), 0) / m.length).toFixed(2)} %` : '-',
    };
  }, [focusAddr, model, linkMetrics]);

  const box = 'rounded-[10px] border border-border bg-card shadow-card';
  const field = 'h-9 w-full rounded-[7px] border border-border bg-card px-2 text-[13px] disabled:opacity-50';
  const node = focusAddr && model.nodes[focusAddr];
  const lossOf = (s) => (s.max_loss > 0 ? `丢包 ${Number(s.max_loss).toFixed(1)}%` : s.max_delay > 0 ? `延迟 ${Number(s.max_delay).toFixed(0)} ms` : '');

  if (empty) {
    return (
      <EmptyState sx={{ pt: '200px', fontSize: 14 }}>
        尚无拓扑数据：请到「系统配置 → 节点管理」添加节点并配置监测关系，或检查本节点配置是否完整（系统配置 → 高级 JSON）
      </EmptyState>
    );
  }
  return (
    <div ref={rootRef} className="relative flex h-full flex-col bg-background max-[900px]:block">
      <div className="px-5 pt-3 max-[900px]:p-0 min-[1180px]:hidden"><TopbarTime tw={tw} /></div>
      <div className="relative min-h-0 flex-1 max-[900px]:flex max-[900px]:flex-col max-[900px]:gap-3">
        <div className={cn('h-full', narrow && 'order-last h-[min(110vw,560px)] overflow-hidden rounded-[10px] border border-border bg-card')}>
          <TopoCanvas
            model={model} st={st} state={state} metrics={linkMetrics} focusAddr={focusAddr} narrow={narrow} isFs={isFs} onToggleFs={toggleFs}
            onSelectNode={select}
            onClickEdge={(edge) => setDiag(edge)}
            onDrillGroup={(grp) => update({ view: 'all', group: grp })}
            controls={<Button variant="ghost" className="h-7 px-2" onClick={(e) => setPop(e.currentTarget)}><ListFilter />筛选{filters > 0 && <Tag tone="ok">{filters}</Tag>}</Button>}
          />
        </div>

        {node && card && (
          <section aria-label="当前节点" className={cn(box, 'w-[232px] px-4 py-3.5 min-[901px]:max-[1179px]:w-[190px] min-[901px]:absolute min-[901px]:left-[18px] min-[901px]:top-[18px] max-[900px]:w-full')}>
            <div className="flex items-center text-xs text-muted"><span className="flex-1">当前节点</span><Button variant="ghost" size="icon" className="-my-1.5 -mr-2 size-7" aria-label="取消选中" title="取消选中" onClick={() => select('')}><X /></Button></div>
            <div className="mt-1 truncate font-mono text-[15px] font-semibold" title={focusAddr}>{node.name}</div>
            <div className="mb-2 mt-0.5 text-[13px] text-secondary">{[cityOf(node.name), st.nodeBad[focusAddr] ? '无法访问' : node.source ? '探测节点' : '被测目标'].filter(Boolean).join(' · ')}</div>
            {[['直连链路', `${card.links} 条`], ['平均延迟', card.avg], ['平均丢包', card.loss]].map(([k, v]) => (
              <div key={k} className={cn('flex justify-between border-t border-line py-2 text-[13px] last:pb-0', k !== '平均延迟' && 'min-[901px]:max-[1179px]:hidden')}><span className="text-secondary">{k}</span><b className="font-mono font-semibold tabular-nums">{v}</b></div>
            ))}
          </section>
        )}

        <div className="flex w-[250px] flex-col gap-2.5 min-[901px]:absolute min-[901px]:right-[18px] min-[901px]:top-[18px] max-[900px]:w-full">
          {suspects.length > 0 && (
            <section aria-label="异常线路" className={cn(box, 'overflow-hidden')}>
              <div className="flex items-center gap-2 px-4 pb-1 pt-3 text-[13px] font-semibold"><Dot tone="bad" />{suspects.length} 处{suspects.every((s) => !s.kind.startsWith('node_')) ? '异常线路' : '故障'}</div>
              {suspects.slice(0, 5).map((s, i) => {
                const isNode = s.kind.startsWith('node_');
                const lasted = isNode ? '' : lastedText(events, s.node, s.peer);
                return (
                  <button key={`${s.kind}|${s.node}|${s.peer || i}`} type="button" title={plainEvidence(s)} disabled={!s.ip}
                    onClick={() => { if (isNode || !s.peer_ip) { if (s.ip !== focusAddr) select(s.ip); } else setDiag({ from: s.ip, to: s.peer_ip, fromName: s.node, toName: s.peer }); }}
                    className="block w-full px-4 py-2 text-left outline-none last:pb-3 hover:bg-accent/60 focus-visible:bg-accent">
                    <span className="block truncate font-mono text-xs font-semibold">{isNode ? s.node : `${s.node} ${s.kind === 'link_bi' ? '↔' : '→'} ${s.peer}`}</span>
                    <span className="block text-xs text-muted">{[lossOf(s) || s.kind_label, lasted && `持续 ${lasted}`].filter(Boolean).join('，')}</span>
                  </button>
                );
              })}
            </section>
          )}
          {failCount > 0 && (
            <div className={cn(box, 'flex items-center gap-2 px-4 py-2.5 text-xs text-warn')}>
              <span className="flex-1">{failCount} / {sources.length} 个探测节点没有返回状态，部分连线可能不是最新的</span>
              <Button onClick={() => tw.refresh()}>重试</Button>
            </div>
          )}
        </div>
      </div>

      {/* 切换全屏会换挂载点, 用 key 重建, 否则关闭动画中断会残留一层透明遮罩 */}
      <Popover key={isFs ? 'fs' : 'page'} open={!!pop} anchorEl={pop} onClose={() => setPop(null)} container={container}
        anchorOrigin={{ vertical: 'top', horizontal: 'right' }} transformOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        slotProps={{ paper: { sx: { mt: '-8px', width: 'min(320px, calc(100vw - 24px))' } } }}>
        <div className="flex flex-col gap-3 p-4 text-[13px]">
          <Autocomplete size="small" disableClearable autoHighlight disabled={grouped} disablePortal
            options={nodeOptions} value={focusAddr} getOptionLabel={(a) => (a ? model.nodes[a].name : '不选中节点')}
            onChange={(_, v) => { if (v !== focusAddr) select(v); }}
            renderOption={(props, a) => { const { key, ...rest } = props; return <li key={a || '__all'} {...rest}>{a ? model.nodes[a].name : '不选中节点'}</li>; }}
            renderInput={(params) => <TextField {...params} label="查看节点" placeholder="搜索节点" />} />
          {model.groupNames.length >= 2 && (
            <select aria-label="视图" value={state.view} onChange={(e) => update({ view: e.target.value })} className={field}>
              <option value="all">显示全部节点</option><option value="group">按分组聚合</option>
            </select>
          )}
          <select aria-label="分组" value={state.group} disabled={grouped} onChange={(e) => update({ group: e.target.value })} className={field}>
            <option value="">全部分组</option>
            {model.groupNames.map((g) => <option key={g} value={g}>{g}</option>)}
          </select>
          <label className="flex cursor-pointer items-center justify-between">只看异常<input type="checkbox" className="size-4 accent-primary" checked={state.badOnly} onChange={(e) => update({ badOnly: e.target.checked })} /></label>
          <label className="flex cursor-pointer items-center justify-between">声音报警<input type="checkbox" className="size-4 accent-primary" checked={sound} onChange={onSound} /></label>
          <div className="-mx-4 max-h-52 overflow-y-auto border-y border-line py-1">
            {sources.map((a) => {
              const x = (status[a] || {}).st;
              return (
                <button key={a} type="button" onClick={() => { if (a !== focusAddr) select(a); setPop(null); }} className={cn('flex h-8 w-full items-center gap-2 px-4 text-left outline-none hover:bg-accent focus-visible:bg-accent', a === focusAddr && 'bg-accent')}>
                  <Dot tone={x === 'ok' ? 'ok' : x === 'fail' ? 'bad' : 'neutral'} /><span className="flex-1 truncate font-mono text-xs">{model.nodes[a].name}</span><span className="text-xs text-muted">{x === 'ok' ? '在线' : x === 'fail' ? '无法访问' : '查询中'}</span>
                </button>
              );
            })}
          </div>
          <Button onClick={() => navigate('/alerts.html')}>查看报警记录</Button>
        </div>
      </Popover>
      <DiagDialog container={container} diag={diag} range={tw.range} selfAddr={cfg.Addr} port={cfg.Port} onClose={() => setDiag(null)} />
    </div>
  );
}
