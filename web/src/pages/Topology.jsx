import { useEffect, useMemo, useRef, useState } from 'react';
import { useMediaQuery } from '@mui/material';
import {
  Autocomplete, Box, Button, Checkbox, FormControlLabel, MenuItem, Select, Stack, Switch, TextField,
} from '@mui/material';
import { Badge, EmptyState, Mono, Panel, Spinner, ToolbarBox, ToolbarLabel } from '../components/ui';
import { TimeToolbar, useTimeWindow } from '../components/TimeFilter';
import EChart from '../components/EChart';
import { asnLookup, getJSON, proxyTopologyUrl, rangeQueryString, runPool } from '../api';
import { useApp } from '../boot';
import { palette } from '../theme';
import { applyStatus, baseOption, buildGraph, buildModel } from './topology/graph';
import DiagDialog from './topology/DiagDialog';

const STATE_KEY = 'sp-topo-state';
const NARROW = '@media (max-width: 960px)';
const chartBoxSx = { height: 'calc(100vh - 270px)', minHeight: 420, [NARROW]: { height: '56vh', minHeight: 360 } };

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

const selectSx = {
  fontSize: 13.5,
  '& .MuiSelect-select': { py: '5px', pl: '8px', pr: '28px !important', minHeight: 'unset' },
};

/* 旧版 .switch: 38×22 圆角开关 */
const switchSx = {
  width: 38, height: 22, p: 0,
  '& .MuiSwitch-switchBase': {
    p: '2px', '&.Mui-checked': { transform: 'translateX(16px)', color: '#fff' },
    '&.Mui-checked + .MuiSwitch-track': { bgcolor: palette.primary, opacity: 1 },
  },
  '& .MuiSwitch-thumb': { width: 18, height: 18, boxShadow: '0 1px 3px rgba(0,0,0,.25)' },
  '& .MuiSwitch-track': { borderRadius: 999, bgcolor: '#cbd5e1', opacity: 1 },
};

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
  const [topoDiag, setTopoDiag] = useState(null);
  const [sound, setSound] = useState(true);
  const soundRef = useRef(sound);
  soundRef.current = sound;
  const [diag, setDiag] = useState(null);
  const lastGood = useRef({ data: [], links: [] });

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
          if (res.diagnosis) setTopoDiag(res.diagnosis);
          return;
        }
      } catch (e) {
        if (!alive || (e && e.name === 'AbortError' && ctrl.signal.aborted)) return;
      }

      // 降级路径（兼容旧版本后端）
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
  }, [tw.range, tw.custom]); // eslint-disable-line react-hooks/exhaustive-deps

  // 自动刷新链路状态(只重新拉数据, 不整页重载, 诊断弹窗和筛选保持不变)
  useEffect(() => {
    if (empty) return undefined;
    const t = setInterval(() => {
      if (!document.hidden) tw.refresh();
    }, ((cfg.Base || {}).Refresh || 1) * 60 * 1000);
    return () => clearInterval(t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const st = useMemo(() => applyStatus(model, status), [model, status]);
  const phone = useMediaQuery('(max-width:600px)');
  // 手机屏幕节点缩小到约 60%, 环形布局放得下
  const drawCfg = useMemo(() => (phone
    ? { ...topoCfg, Tsymbolsize: String(Math.round((parseInt(topoCfg.Tsymbolsize, 10) || 70) * 0.6)) }
    : topoCfg), [topoCfg, phone]);
  const graph = useMemo(() => buildGraph(model, st, state, drawCfg), [model, st, state, drawCfg]);
  if (!graph.error) lastGood.current = graph;
  const shown = graph.error ? lastGood.current : graph;

  const option = useMemo(() => {
    const o = baseOption();
    o.series[0].data = shown.data;
    o.series[0].links = shown.links;
    // 手机屏幕: 给环形布局留出标签空间, 避免边缘节点被裁掉
    if (phone) Object.assign(o.series[0], { left: 44, right: 44, top: 44, bottom: 28 });
    return o;
  }, [shown, phone]);

  useEffect(() => {
    if (empty) return;
    if (st.hasAlert && soundRef.current && !window.__alertAudio) startAlarm(topoCfg.Tsound || '/alert-soft.wav');
  }, [graph]); // eslint-disable-line react-hooks/exhaustive-deps

  const onSound = (e) => {
    setSound(e.target.checked);
    if (!e.target.checked) stopAlarm();
  };

  const onEvents = {
    // 点击: 连线 → 告警判定诊断; 聚合视图的分组 → 下钻
    click: (p) => {
      if (p.dataType === 'edge') {
        if (!p.data || !p.data._diag) return;
        setDiag({ from: p.data._from, to: p.data._to, fromName: p.data._fromName, toName: p.data._toName });
        return;
      }
      if (p.dataType === 'node' && p.data && p.data._group) update({ view: 'all', group: p.data._group });
    },
    // 悬浮时按需查询 ASN(有缓存), 避免大规模拓扑一次性发起上百个查询
    mouseover: (p) => {
      if (p.dataType === 'node' && p.data && p.data._addr) asnLookup(p.data._addr);
    },
  };

  const grouped = state.view === 'group';
  const nodeOptions = useMemo(() => [''].concat(model.nodeOpts.map((o) => o.addr)), [model]);
  const failCount = sources.filter((a) => status[a] && status[a].st === 'fail').length;
  const staleBanner = !empty && (graph.error || failCount > 0);
  const overlayText = graph.error || (shown.data && shown.data.length === 0 ? '当前筛选条件下没有匹配的节点 / 链路' : '');

  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 280px', gap: 2, alignItems: 'start', [NARROW]: { gridTemplateColumns: '1fr' } }}>
      <Panel title="拓扑" sub="实线 = 正常，红色虚线 = 告警；点击连线查看诊断 · 链路颜色按所选时间窗口内的告警判定" sx={{ minWidth: 0 }}>
        {staleBanner && (
          <Box sx={{
            mb: 1.5, px: 1.5, py: 1, borderRadius: 1.5, bgcolor: '#fffbeb', border: '1px solid #fde68a',
            color: '#92400e', fontSize: 12.5, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, flexWrap: 'wrap',
          }}>
            <span>
              {graph.error
                ? '拓扑渲染数据过期（当前沿用上次有效视图）'
                : `${failCount} / ${sources.length} 个探测节点状态拉取失败，图中部分连线可能不是最新状态`}
            </span>
            <Button size="small" variant="outlined" onClick={() => tw.refresh()}
              sx={{ py: '2px', px: 1.25, fontSize: 12, minWidth: 0, color: '#92400e', borderColor: '#f59e0b' }}>
              立即重试
            </Button>
          </Box>
        )}
        <ToolbarBox>
          <TimeToolbar tw={tw} inline sx={{ flex: '1 1 auto', minWidth: 0 }} />
          <Stack direction="row" alignItems="center" gap={1} flexWrap="wrap" sx={{ minWidth: 0 }}>
            <ToolbarLabel>视图</ToolbarLabel>
            {model.groupNames.length >= 2 && (
              <Select size="small" value={state.view} sx={{ ...selectSx, minWidth: 120 }} title="节点很多时建议用「按分组聚合」"
                onChange={(e) => update({ view: e.target.value })}>
                <MenuItem value="all">全部节点</MenuItem>
                <MenuItem value="group">按分组聚合</MenuItem>
              </Select>
            )}
            <Select size="small" displayEmpty value={state.group} disabled={grouped} sx={{ ...selectSx, maxWidth: 150 }} title="只看某个分组"
              onChange={(e) => update({ group: e.target.value })}>
              <MenuItem value="">全部分组</MenuItem>
              {model.groupNames.map((g) => <MenuItem key={g} value={g}>{g}</MenuItem>)}
            </Select>
            <Autocomplete size="small" disableClearable autoHighlight disabled={grouped}
              options={nodeOptions} value={state.qAddr}
              getOptionLabel={(a) => (a ? model.nodes[a].name : '全部节点')}
              onChange={(_, v) => update({ qAddr: v || '' })}
              renderOption={(props, a) => {
                const { key, ...rest } = props;
                return <li key={a || '__all'} {...rest}>{a ? model.nodes[a].name : '全部节点'}</li>;
              }}
              slotProps={{ popper: { sx: { minWidth: 200 } } }}
              sx={{ width: 180, '& .MuiOutlinedInput-root': { py: '1px !important', fontSize: 13.5 } }}
              renderInput={(params) => <TextField {...params} title="只看某个节点" placeholder="搜索节点" />} />
          </Stack>
          <Stack direction="row" alignItems="center" gap={1} flexWrap="wrap">
            <FormControlLabel
              control={<Checkbox size="small" checked={state.badOnly} onChange={(e) => update({ badOnly: e.target.checked })}
                sx={{ p: 0, mr: '7px', '& .MuiSvgIcon-root': { fontSize: 18 } }} />}
              label="只看异常"
              sx={{ m: 0, py: '4px', '& .MuiFormControlLabel-label': { fontSize: 12.5, fontWeight: 600, color: palette.text2 },
                '&:hover .MuiFormControlLabel-label': { color: palette.primary } }} />
            <Stack direction="row" alignItems="center" sx={{ gap: '7px', fontSize: 12.5, color: palette.text2 }}>
              <Switch checked={sound} onChange={onSound} disableRipple sx={switchSx} inputProps={{ 'aria-label': '声音报警' }} />
              声音报警
            </Stack>
          </Stack>
        </ToolbarBox>
        <Box sx={{ position: 'relative' }}>
          {empty ? (
            <Box sx={chartBoxSx}>
              <EmptyState icon="🔗" sx={{ pt: '200px', fontSize: 14 }}>
                尚无拓扑数据：请到「系统配置 → 节点管理」添加节点并配置监测关系，或检查本节点配置是否完整（系统配置 → 高级 JSON）
              </EmptyState>
            </Box>
          ) : (
            <Box sx={{ ...chartBoxSx, position: 'relative' }}>
              <Box component="svg" viewBox="0 0 400 400" preserveAspectRatio="xMidYMid meet" aria-hidden
                sx={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none', opacity: 0.5 }}>
                {[60, 100, 140, 178].map((r) => (
                  <circle key={r} cx={200} cy={200} r={r} fill="none" stroke="#e2e8f0" strokeWidth={1} />
                ))}
                {Array.from({ length: 12 }).map((_, k) => {
                  const a = (k * 30 - 90) * (Math.PI / 180);
                  return <line key={k} x1={200} y1={200} x2={200 + 178 * Math.cos(a)} y2={200 + 178 * Math.sin(a)} stroke="#eef2f7" strokeWidth={1} />;
                })}
              </Box>
              <Box sx={{ position: 'relative', height: '100%' }}>
                <EChart option={option} notMerge={false} height="100%" onEvents={onEvents} />
              </Box>
            </Box>
          )}
          {!empty && overlayText && (
            <EmptyState sx={{ position: 'absolute', left: 0, right: 0, top: '45%', pointerEvents: 'none', fontSize: 14 }}>{overlayText}</EmptyState>
          )}
          {!empty && graph.hint && (
            <Box sx={{ position: 'absolute', left: 18, bottom: 10, fontSize: 14 }}>{graph.hint}</Box>
          )}
        </Box>
      </Panel>

      <Box sx={{ minWidth: 0 }}>
        {topoDiag && (
          <Panel
            title={<>矩阵定位 {topoDiag.bad_cells > 0 ? <Badge tone="red">{(topoDiag.suspects || []).length} 处</Badge> : <Badge tone="green">正常</Badge>}</>}
            sub={topoDiag.bad_cells > 0 ? '点击嫌疑节点聚焦一跳拓扑' : `${topoDiag.total_cells} 条监测链路均正常`}
            sx={{ mb: 2 }}
            bodySx={{ p: topoDiag.bad_cells > 0 ? '10px 12px' : '12px 16px' }}
          >
            {topoDiag.bad_cells > 0 && (topoDiag.suspects || []).length > 0 ? (
              <Stack gap={1}>
                {topoDiag.suspects.slice(0, 5).map((s, idx) => {
                  const targetAddr = s.ip || '';
                  const focused = !!targetAddr && state.qAddr === targetAddr;
                  const title = s.kind.startsWith('node_') ? s.node : `${s.node} ${s.kind === 'link_bi' ? '↔' : '→'} ${s.peer}`;
                  return (
                    <Box key={idx} onClick={() => targetAddr && update({ view: 'all', qAddr: focused ? '' : targetAddr })}
                      sx={{
                        p: '8px 10px', borderRadius: '8px', cursor: targetAddr ? 'pointer' : 'default',
                        bgcolor: focused ? '#fef2f2' : '#fff5f5',
                        border: `1px solid ${focused ? '#ef4444' : '#fecaca'}`,
                        transition: 'all .12s', '&:hover': { borderColor: '#ef4444' },
                      }}>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: 0.4, flexWrap: 'wrap' }}>
                        <Badge tone={s.kind.startsWith('node_') || s.kind === 'link_bi' ? 'red' : 'yellow'}>{s.kind_label}</Badge>
                        <Box component="b" sx={{ fontSize: 12.5 }}>{title}</Box>
                      </Box>
                      <Box sx={{ fontSize: 11.5, color: palette.text2, lineHeight: 1.4 }}>{s.evidence}</Box>
                    </Box>
                  );
                })}
              </Stack>
            ) : (
              <Box sx={{ fontSize: 12.5, color: '#047857' }}>当前拓扑下无告警链路。</Box>
            )}
          </Panel>
        )}

        <Panel title="节点状态" sub={empty ? '' : `${sources.length} 个探测节点 · 点击聚焦`} sx={{ mb: 2 }}
          bodySx={{ p: '8px 0', maxHeight: 380, overflowY: 'auto' }}>
          <Box component="table" sx={{
            width: '100%', borderCollapse: 'collapse', fontSize: 13.5, lineHeight: 'normal',
            '& td': { p: '10px 16px', borderBottom: '1px solid #f1f5f9', verticalAlign: 'middle' },
            '& tr': { cursor: 'pointer' },
            '& tr:hover': { background: '#f8fafc' },
            '& tr:last-child td': { borderBottom: 'none' },
          }}>
            <tbody>
              {!empty && sources.map((addr) => {
                const s = status[addr] || { st: 'pending' };
                const focused = state.qAddr === addr;
                return (
                  <tr key={addr} onClick={() => update({ view: 'all', qAddr: focused ? '' : addr })}
                    style={focused ? { background: '#eef2ff' } : undefined}>
                    <td>
                      <Box component="span" sx={{ fontWeight: focused ? 700 : 500, color: focused ? palette.primary : 'inherit' }}>
                        {model.nodes[addr].name}
                      </Box><br />
                      <Mono sx={{ fontSize: 11, color: palette.text3 }}>{addr}</Mono>
                    </td>
                    <Box component="td" sx={{ textAlign: 'right' }}>
                      {s.st === 'pending' && <Spinner />}
                      {s.st === 'ok' && <Badge tone="green" dot>在线</Badge>}
                      {s.st === 'fail' && <Badge tone="red" dot>不可达</Badge>}
                    </Box>
                  </tr>
                );
              })}
            </tbody>
          </Box>
        </Panel>
        <Button component="a" href="/alerts.html" onClick={(e) => { if (!e.metaKey && !e.ctrlKey) { e.preventDefault(); navigate('/alerts.html'); } }}
          variant="outlined" fullWidth sx={{ py: '8px', fontSize: 13.5 }}>
          查看报警记录 →
        </Button>
      </Box>

      <DiagDialog diag={diag} range={tw.range} selfAddr={cfg.Addr} port={cfg.Port} onClose={() => setDiag(null)} />
    </Box>
  );
}
