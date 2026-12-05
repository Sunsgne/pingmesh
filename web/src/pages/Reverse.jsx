import { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Button, Checkbox, Chip, Stack, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import { Badge, EmptyState, Panel, Spinner } from '../components/ui';
import { cardGrid, PingCard } from '../components/PingCard';
import { TimeToolbar, useTimeWindow } from '../components/TimeFilter';
import PingChartDialog from '../components/PingChartDialog';
import { delayLevel, fmtMs, getJSON, meshQueryString, nodeBase, nodeName, sourceNodes } from '../api';
import { mono, palette } from '../theme';

// 反向 Ping 监控: 选定一个被测目标节点，汇总全网「所有其他探测节点 → 该目标」的曲线，
// 并实时计算入向健康汇总，快速分辨单链路故障 vs 目标节点入向瓶颈。
export default function Reverse({ config: rootCfg }) {
  const tw = useTimeWindow('reverse-time', 120);
  const nodes = useMemo(() => sourceNodes(rootCfg), [rootCfg]);
  const [target, setTarget] = useState(rootCfg.Addr);
  const [matrix, setMatrix] = useState(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState(false);
  const [badOnly, setBadOnly] = useState(false);
  const [sortBy, setSortBy] = useState('anomaly');
  const [chart, setChart] = useState(null);

  const loadMatrix = useCallback((fresh = false) => {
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

  useEffect(() => loadMatrix(false), [loadMatrix]);

  useEffect(() => {
    const ms = Math.max(1, (rootCfg.Base && rootCfg.Base.Refresh) || 1) * 60 * 1000;
    const t = setInterval(() => {
      if (!document.hidden && !tw.custom) tw.refresh();
    }, ms);
    return () => clearInterval(t);
  }, [rootCfg.Base, tw.custom, tw.refresh]);

  const targetName = nodeName(rootCfg, target);
  // 只保留真正监测该目标的探测节点: 目标在其 Ping 列表, 或其拓扑告警规则里有该目标。
  // 原先对 Ping 缺省/为空的节点一律放行, 会混入根本不探测该目标的节点, 卡片拉到空数据。
  const rawSources = useMemo(() => nodes.filter((n) => {
    if (n.Addr === target) return false;
    const pingsTarget = Array.isArray(n.Ping) && n.Ping.includes(target);
    const topoTarget = Array.isArray(n.Topology) && n.Topology.some((t) => t && t.Addr === target);
    return pingsTarget || topoTarget;
  }), [nodes, target]);

  // 入向汇总指标
  const summary = useMemo(() => {
    if (!matrix || !matrix.rows) return null;
    let total = 0; let bad = 0; let sumD = 0; let maxLoss = 0;
    const bySrc = {};
    for (const s of rawSources) {
      const row = matrix.rows[s.Addr];
      const c = row && row.cells ? row.cells[target] : null;
      if (!c || c.points === 0) continue;
      const lvl = delayLevel(c.avgdelay, c.loss, c.baseline);
      bySrc[s.Addr] = { ...c, lvl };
      total++;
      sumD += c.avgdelay || 0;
      if ((c.loss || 0) > maxLoss) maxLoss = c.loss;
      if (lvl >= 3) bad++;
    }
    return {
      total, bad, ok: total - bad,
      avgDelay: total ? sumD / total : 0,
      maxLoss,
      suspectedInbound: total >= 3 && bad >= Math.ceil(total * 0.5),
      bySrc,
    };
  }, [matrix, rawSources, target]);

  const sources = useMemo(() => {
    let list = rawSources;
    if (badOnly && summary) {
      list = list.filter((s) => summary.bySrc[s.Addr] && summary.bySrc[s.Addr].lvl >= 3);
    }
    if (sortBy === 'anomaly' && summary) {
      list = [...list].sort((a, b) => {
        const ca = summary.bySrc[a.Addr]; const cb = summary.bySrc[b.Addr];
        const la = ca ? ca.lvl : -1; const lb = cb ? cb.lvl : -1;
        if (lb !== la) return lb - la;
        return ((cb && cb.loss) || 0) - ((ca && ca.loss) || 0) || ((cb && cb.avgdelay) || 0) - ((ca && ca.avgdelay) || 0);
      });
    } else if (sortBy === 'delay' && summary) {
      list = [...list].sort((a, b) => (((summary.bySrc[b.Addr] && summary.bySrc[b.Addr].avgdelay) || 0) - ((summary.bySrc[a.Addr] && summary.bySrc[a.Addr].avgdelay) || 0)));
    }
    return list;
  }, [rawSources, badOnly, sortBy, summary]);

  const openChartFor = (src) => {
    const base = nodeBase(rootCfg, src.Addr);
    const apiurl = base ? `${base}/api/ping.json?ip=${target}` : `/api/ping.json?ip=${target}`;
    const tMember = (rootCfg.Network || {})[target];
    const hasRev = !!(tMember && tMember.Pingmesh && Array.isArray(tMember.Ping) && tMember.Ping.includes(src.Addr));
    const tBase = nodeBase(rootCfg, target);
    const reverseUrl = hasRev ? (tBase ? `${tBase}/api/ping.json?ip=${src.Addr}` : `/api/ping.json?ip=${src.Addr}`) : '';
    const diagUrl = base ? `${base}/api/alertdiag.json?target=${encodeURIComponent(target)}` : `/api/alertdiag.json?target=${encodeURIComponent(target)}`;
    setChart({
      title: `${src.Name} → ${targetName} (${target})`,
      apiurl,
      reverseUrl,
      reverseTitle: `${targetName} → ${src.Name} (${src.Addr})`,
      diagUrl,
      start: tw.range.start,
      end: tw.range.end,
    });
  };

  return (
    <>
      <Panel
        title="反向 Ping 监控"
        sub="选择一个目标节点，查看各地探测节点到该目标的网络质量（其他节点 → 所选目标）"
        actions={(
          <>
            {loading && <Spinner />}
            <Button size="small" variant="outlined" onClick={() => { tw.refresh(); loadMatrix(true); }} sx={{ py: '4px', fontSize: 12.5, minWidth: 0 }}>刷新</Button>
          </>
        )}
      >
        <TimeToolbar tw={tw} />
        <Stack direction="row" flexWrap="wrap" gap={1} sx={{ mb: 1.75, '@media (max-width:900px)': { gap: '6px' } }}>
          {nodes.map((n) => {
            const active = n.Addr === target;
            return (
              <Chip key={n.Addr} label={n.Name} clickable onClick={() => setTarget(n.Addr)}
                sx={{
                  height: 30, fontSize: 12.5, borderRadius: 999, '& .MuiChip-label': { px: '14px' },
                  '@media (max-width:900px)': { height: 28, fontSize: 12, '& .MuiChip-label': { px: '11px' } },
                  ...(active
                    ? { bgcolor: palette.primary, border: `1px solid ${palette.primary}`, color: '#fff', '&:hover': { bgcolor: palette.primary } }
                    : { bgcolor: '#fff', border: `1px solid ${palette.border}`, color: palette.text2, '&:hover': { bgcolor: '#fff', borderColor: palette.primary2, color: palette.primary } }),
                }} />
            );
          })}
        </Stack>

        {summary && summary.total > 0 && (
          <Box sx={{
            mb: 2, px: 1.75, py: 1.25, borderRadius: '10px',
            border: `1px solid ${summary.bad > 0 ? '#fecaca' : '#d1fae5'}`,
            bgcolor: summary.bad > 0 ? '#fff5f5' : '#ecfdf5',
            display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1.5,
          }}>
            <Badge tone={summary.suspectedInbound ? 'red' : (summary.bad > 0 ? 'yellow' : 'green')} dot>
              {summary.suspectedInbound ? '疑似目标入向瓶颈' : (summary.bad > 0 ? '部分源入向异常' : '入向全通')}
            </Badge>
            <Typography sx={{ fontSize: 12.5, fontFamily: mono, color: palette.text2 }}>
              正常 <b>{summary.ok}</b> / 异常 <b style={{ color: summary.bad > 0 ? '#dc2626' : undefined }}>{summary.bad}</b> ·
              入向均延迟 <b>{fmtMs(summary.avgDelay)}ms</b> · 最大丢包 <b>{summary.maxLoss.toFixed(1)}%</b>
            </Typography>
            <Box sx={{ flex: 1 }} />
            <Box component="label" sx={{
              display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 12.5, fontWeight: 600,
              color: badOnly ? '#b91c1c' : palette.text2, cursor: 'pointer', userSelect: 'none',
              px: 1.1, py: '3px', borderRadius: 2, border: `1px solid ${badOnly ? '#fca5a5' : palette.border}`, bgcolor: '#fff',
            }}>
              <Checkbox size="small" checked={badOnly} onChange={(e) => setBadOnly(e.target.checked)} sx={{ p: 0, '& svg': { fontSize: 16 } }} />
              仅看异常
            </Box>
            <ToggleButtonGroup exclusive size="small" value={sortBy} onChange={(_, v) => v && setSortBy(v)}
              sx={{ bgcolor: '#fff', '& .MuiToggleButton-root': { py: '3px', px: '10px', fontSize: 12 } }}>
              <ToggleButton value="anomaly">异常优先</ToggleButton>
              <ToggleButton value="delay">延迟降序</ToggleButton>
              <ToggleButton value="default">默认</ToggleButton>
            </ToggleButtonGroup>
          </Box>
        )}

        <Box sx={cardGrid}>
          {sources.map((src) => {
            const base = nodeBase(rootCfg, src.Addr);
            const apiurl = base ? `${base}/api/ping.json?ip=${target}` : `/api/ping.json?ip=${target}`;
            return (
              <PingCard
                key={`${src.Addr}|${target}`}
                title={`${src.Name} → ${targetName}`}
                target={src.Addr}
                apiurl={apiurl}
                range={tw.range}
                onOpen={() => openChartFor(src)}
              />
            );
          })}
        </Box>
        {err && !matrix && (
          <EmptyState icon="⚠️">
            <Box sx={{ mb: 1 }}>加载入向汇总失败，请稍后重试</Box>
            <Button size="small" variant="outlined" onClick={() => loadMatrix(true)}>重试</Button>
          </EmptyState>
        )}
        {rawSources.length === 0 && <EmptyState icon="📥">没有其他探测节点在监测 {targetName}</EmptyState>}
        {rawSources.length > 0 && sources.length === 0 && <EmptyState icon="✅">各地探测节点到 {targetName} 均正常</EmptyState>}
      </Panel>
      <PingChartDialog chart={chart} onClose={() => setChart(null)} />
    </>
  );
}
