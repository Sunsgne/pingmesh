import { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Button, Checkbox, Chip, Stack, TextField, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import { EmptyState, Panel, Spinner, StatCard } from '../components/ui';
import { STAT_ICONS } from '../components/icons';
import { cardGrid, gridCols, PingCard } from '../components/PingCard';
import { TimeToolbar, useTimeWindow } from '../components/TimeFilter';
import PingChartDialog from '../components/PingChartDialog';
import HealthRadar from '../components/HealthRadar';
import { delayLevel, fmtMs, getJSON, meshQueryString, nodeBase, nodeName, sourceNodes } from '../api';
import { buildRadarModel } from '../radar';
import { useApp } from '../boot';
import { mono, palette } from '../theme';

export default function Overview({ config: rootCfg }) {
  const { navigate } = useApp();
  const tw = useTimeWindow('index-time', 120);
  const nodes = useMemo(() => sourceNodes(rootCfg), [rootCfg]);
  const [agent, setAgent] = useState(rootCfg.Addr);
  const [matrix, setMatrix] = useState(null);
  const [loading, setLoading] = useState(true);
  const [badOnly, setBadOnly] = useState(false);
  const [sortBy, setSortBy] = useState('anomaly'); // 'anomaly' | 'delay' | 'default'
  const [kw, setKw] = useState('');
  const [chart, setChart] = useState(null);

  const isSelf = agent === rootCfg.Addr;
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
      .then((res) => { if (res && res.rows) setMatrix(res); })
      .catch(() => {})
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
        if (lvl >= 3) {
          bad++;
          badList.push({
            from: s.Addr, fromName: s.Name, to: t, toName: nodeName(rootCfg, t),
            delay: c.avgdelay || 0, loss: c.loss || 0, lvl,
          });
        }
      }
    }
    badList.sort((a, b) => (b.loss - a.loss) || (b.delay - a.delay));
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

  const radar = useMemo(
    () => (matrix && matrix.rows ? buildRadarModel(rootCfg, matrix.rows, nodes) : null),
    [matrix, nodes, rootCfg],
  );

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

  const manualRefresh = useCallback(() => {
    tw.refresh();
    loadFleet(true);
  }, [tw, loadFleet]);

  const hasFleetAlert = (fleet.bad > 0) || ((fleet.failed || []).length > 0) || (fleet.diag && fleet.diag.bad_cells > 0);

  return (
    <>
      <Box sx={{ ...gridCols(4), mb: 2 }}>
        <StatCard tone="indigo" icon={STAT_ICONS.nodes} value={`${fleet.online} / ${nodes.length}`} label="在线探测节点" />
        <StatCard tone="green" icon={STAT_ICONS.globe} value={fleet.links} label="全网监测链路" />
        <StatCard tone="yellow" icon={STAT_ICONS.clock} value={fleet.avg} label={`全网平均延迟 (${tw.label})`} />
        <StatCard tone={fleet.bad > 0 ? 'red' : 'green'} icon={STAT_ICONS.warn} value={fleet.bad} label={`全网异常链路 (${tw.label})`} />
      </Box>

      {matrix && radar && (
        <Box sx={{
          mb: 2, borderRadius: '16px', overflow: 'hidden',
          background: 'radial-gradient(130% 120% at 25% 0%, #0f1b38 0%, #0a1222 60%, #070d1c 100%)',
          border: '1px solid #16233f', boxShadow: '0 16px 44px rgba(7,13,28,.35)',
          display: 'grid', gridTemplateColumns: '360px 1fr', alignItems: 'stretch',
          '@media (max-width:860px)': { gridTemplateColumns: '1fr' },
        }}>
          <Box sx={{ p: '14px 10px', borderRight: '1px solid #16233f', '@media (max-width:860px)': { borderRight: 'none', borderBottom: '1px solid #16233f' } }}>
            <HealthRadar cfg={rootCfg} blips={radar.blips} arcs={radar.arcs} stats={radar.stats}
              onPick={(addr) => setAgent(addr)} activeAddr={agent} height={300} dense />
          </Box>
          <Box sx={{ p: '18px 20px', display: 'flex', flexDirection: 'column', minWidth: 0 }}>
            <Stack direction="row" alignItems="center" gap={1.25} flexWrap="wrap">
              <Box component="span" sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: hasFleetAlert ? '#f43f5e' : '#34d399', boxShadow: `0 0 8px ${hasFleetAlert ? '#f43f5e' : '#34d399'}` }} />
              <Typography sx={{ fontSize: 14, fontWeight: 700, color: hasFleetAlert ? '#fb7185' : '#5eead4' }}>
                {hasFleetAlert ? '全网异常速览' : '全网态势正常'}
              </Typography>
              <Box sx={{ flex: 1 }} />
              <Button size="small" variant="text" onClick={() => navigate('/pingmesh.html')}
                sx={{ py: '3px', px: 1.25, fontSize: 12, color: '#a5b4fc', '&:hover': { color: '#c7d2fe', bgcolor: 'rgba(255,255,255,.06)' } }}>
                打开矩阵定位 →
              </Button>
            </Stack>
            <Typography sx={{ fontSize: 13, color: '#cbd5e1', mt: 1, lineHeight: 1.5 }}>
              {hasFleetAlert
                ? (fleet.diag && fleet.diag.bad_cells > 0
                  ? `${fleet.diag.headline}（覆盖 ${fleet.diag.bad_cells} 条异常链路）`
                  : `当前窗口检测到 ${fleet.bad} 条异常链路`)
                : `所有 ${fleet.online} 个在线探测节点、${fleet.links} 条监测链路均处于健康水平`}
            </Typography>
            {fleet.topBad.length > 0 ? (
              <>
                <Typography sx={{ fontSize: 11, color: '#64748b', fontWeight: 700, letterSpacing: '.06em', mt: 2, mb: 1 }}>最痛的链路（点击看曲线）</Typography>
                <Stack direction="row" flexWrap="wrap" gap={0.75}>
                  {fleet.topBad.map((b) => (
                    <Chip key={`${b.from}|${b.to}`} size="small" clickable onClick={() => openChartFor(b.from, b.to)}
                      label={`${b.fromName} → ${b.toName} · ${fmtMs(b.delay)}ms / ${b.loss.toFixed(1)}%`}
                      sx={{ bgcolor: 'rgba(244,63,94,.12)', border: '1px solid rgba(244,63,94,.4)', color: '#fecaca', fontWeight: 600, fontFamily: mono, fontSize: 11.5, '&:hover': { bgcolor: 'rgba(244,63,94,.22)' } }} />
                  ))}
                </Stack>
              </>
            ) : (
              <Box sx={{ flex: 1, display: 'flex', alignItems: 'center', mt: 1 }}>
                <Typography sx={{ fontSize: 12.5, color: '#64748b' }}>声呐持续扫描全网链路，发现异常会立刻在雷达上脉冲高亮。点击任意血条可直接查看该节点的正向监控。</Typography>
              </Box>
            )}
          </Box>
        </Box>
      )}

      <Panel
        title="正向 Ping 监控"
        sub="点击任意卡片查看高清曲线、正反向对照与告警规则判定"
        actions={(
          <>
            {loading && <Spinner />}
            <Button size="small" variant="outlined" onClick={manualRefresh} sx={{ py: '4px', fontSize: 12.5, minWidth: 0 }}>刷新</Button>
          </>
        )}
      >
        <TimeToolbar tw={tw} />
        <Stack direction="row" flexWrap="wrap" gap={1} sx={{ mb: 1.75 }}>
          {nodes.map((n) => {
            const active = n.Addr === agent;
            const nodeRow = matrix && matrix.rows && matrix.rows[n.Addr];
            const nodeBadCnt = nodeRow && nodeRow.cells
              ? Object.entries(nodeRow.cells).filter(([t, c]) => t !== n.Addr && c && c.points > 0 && delayLevel(c.avgdelay, c.loss, c.baseline) >= 3).length
              : 0;
            return (
              <Chip key={n.Addr} label={nodeBadCnt > 0 ? `${n.Name} (${nodeBadCnt})` : n.Name} clickable onClick={() => setAgent(n.Addr)}
                sx={{
                  height: 30, fontSize: 12.5, borderRadius: 999, '@media (max-width:900px)': { height: 28, fontSize: 12 },
                  ...(active
                    ? { bgcolor: palette.primary, color: '#fff', '&:hover': { bgcolor: palette.primary } }
                    : nodeBadCnt > 0
                      ? { bgcolor: '#fef2f2', border: '1px solid #fca5a5', color: '#b91c1c', fontWeight: 600, '&:hover': { bgcolor: '#fee2e2' } }
                      : { bgcolor: '#fff', border: `1px solid ${palette.border}`, color: palette.text2, '&:hover': { bgcolor: '#fff', borderColor: palette.primary2, color: palette.primary } }),
                }} />
            );
          })}
        </Stack>

        <Stack direction="row" alignItems="center" flexWrap="wrap" gap={1.25} sx={{ mb: 2 }}>
          <Box component="label" sx={{
            display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 12.5, fontWeight: 600,
            color: badOnly ? '#b91c1c' : palette.text2, cursor: 'pointer', userSelect: 'none',
            px: 1.25, py: '4px', borderRadius: 2, border: `1px solid ${badOnly ? '#fca5a5' : palette.border}`,
            bgcolor: badOnly ? '#fef2f2' : '#fff',
          }}>
            <Checkbox size="small" checked={badOnly} onChange={(e) => setBadOnly(e.target.checked)} sx={{ p: 0, '& svg': { fontSize: 17 } }} />
            仅看异常
          </Box>
          <ToggleButtonGroup exclusive size="small" value={sortBy} onChange={(_, v) => v && setSortBy(v)}
            sx={{ '& .MuiToggleButton-root': { py: '4px', px: '10px', fontSize: 12 } }}>
            <ToggleButton value="anomaly">异常优先</ToggleButton>
            <ToggleButton value="delay">延迟降序</ToggleButton>
            <ToggleButton value="default">配置顺序</ToggleButton>
          </ToggleButtonGroup>
          <TextField size="small" placeholder="搜索目标名 / IP" value={kw} onChange={(e) => setKw(e.target.value)}
            sx={{ width: 170, '& .MuiOutlinedInput-input': { py: '5px', px: '9px', fontSize: 12.5 } }} />
          <Typography sx={{ fontSize: 12, color: palette.text3, ml: 'auto' }}>
            {agentName} · 显示 {targets.length} / {rawTargets.length} 个目标
          </Typography>
        </Stack>

        {rawTargets.length === 0 && (
          <EmptyState icon="📡">当前节点没有配置监测目标，请到「系统配置 - 节点管理」中添加</EmptyState>
        )}
        {rawTargets.length > 0 && targets.length === 0 && (
          <EmptyState icon="✅">{badOnly ? `${agentName} 在当前窗口下所有目标均正常` : '没有匹配的目标节点'}</EmptyState>
        )}
        <Box sx={cardGrid}>
          {targets.map((t) => {
            const tname = nodeName(rootCfg, t);
            const apiurl = base ? `${base}/api/ping.json?ip=${t}` : `/api/ping.json?ip=${t}`;
            return (
              <PingCard key={`${agent}|${t}`} title={`${agentName} → ${tname}`} target={t} apiurl={apiurl} range={tw.range}
                onOpen={() => openChartFor(agent, t)} />
            );
          })}
        </Box>
      </Panel>
      <PingChartDialog chart={chart} onClose={() => setChart(null)} />
    </>
  );
}
