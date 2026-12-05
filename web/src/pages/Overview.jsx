import { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Button, Chip, Stack } from '@mui/material';
import { EmptyState, Panel, Spinner, StatCard } from '../components/ui';
import { STAT_ICONS } from '../components/icons';
import { cardGrid, gridCols, PingCard } from '../components/PingCard';
import { TimeToolbar, useTimeWindow } from '../components/TimeFilter';
import PingChartDialog from '../components/PingChartDialog';
import { useToast } from '../components/Feedback';
import { delayLevel, fmtMs, getJSON, meshQueryString, nodeName, proxyMeshUrl, sourceNodes } from '../api';
import { palette } from '../theme';

export default function Overview({ config: rootCfg }) {
  const toast = useToast();
  const tw = useTimeWindow('index-time', 120);
  const nodes = useMemo(() => sourceNodes(rootCfg), [rootCfg]);
  const [agent, setAgent] = useState(rootCfg.Addr);
  const [agentCfg, setAgentCfg] = useState(null);
  const [cfgErr, setCfgErr] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState({ delay: '-', bad: '-' });
  const [chart, setChart] = useState(null);

  const isSelf = agent === rootCfg.Addr;
  const base = isSelf ? '' : `/api/proxy.json?g=http://${agent}:${rootCfg.Port}`;

  useEffect(() => {
    const ctrl = new AbortController();
    let alive = true;
    setLoading(true);
    setCfgErr('');
    setAgentCfg(null);
    setStats({ delay: '-', bad: '-' });
    if (isSelf) {
      setAgentCfg(rootCfg);
      setLoading(false);
      return () => { alive = false; ctrl.abort(); };
    }
    getJSON(base + '/api/config.json', { timeout: 10000, signal: ctrl.signal })
      .then((cfg) => alive && setAgentCfg(cfg))
      .catch((e) => {
        if (!alive || (e && e.name === 'AbortError')) return;
        setCfgErr('无法连接节点 ' + agent);
        toast('无法连接节点 ' + agent, 'err');
      })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; ctrl.abort(); };
  }, [agent, reloadTick, isSelf, rootCfg]); // eslint-disable-line react-hooks/exhaustive-deps

  // 预设时间窗按配置周期自动推进(后台暂停)，避免页面开久后停留在旧窗口
  useEffect(() => {
    const ms = Math.max(1, (rootCfg.Base && rootCfg.Base.Refresh) || 1) * 60 * 1000;
    const t = setInterval(() => {
      if (!document.hidden && !tw.custom) tw.refresh();
    }, ms);
    return () => clearInterval(t);
  }, [rootCfg.Base, tw.custom, tw.refresh]);

  const self = agentCfg ? (agentCfg.Network || {})[agentCfg.Addr] || {} : {};
  const targets = self.Ping || [];

  useEffect(() => {
    if (!agentCfg) return undefined;
    const ctrl = new AbortController();
    let alive = true;
    const mins = tw.custom ? null : tw.mins;
    const longWin = !!tw.custom || (tw.mins || 0) >= 1440;
    const url = isSelf
      ? '/api/pingmesh.json' + meshQueryString(mins, tw.custom)
      : proxyMeshUrl(agent, rootCfg.Port, mins, tw.custom, longWin ? 30 : 0);
    const timeout = longWin ? 30000 : 12000;
    getJSON(url, { timeout, signal: ctrl.signal }).then((row) => {
      if (!alive) return;
      const cellMap = row.cells || {};
      // 口径与下方正向卡片集合对齐(仅统计当前节点 Ping 目标)
      const list = targets.length > 0 ? targets.map((t) => cellMap[t]).filter(Boolean) : Object.values(cellMap);
      let sum = 0; let bad = 0;
      list.forEach((c) => {
        sum += c.avgdelay;
        if (delayLevel(c.avgdelay, c.loss, c.baseline) >= 3) bad++;
      });
      setStats({ delay: list.length ? fmtMs(sum / list.length) + ' ms' : '-', bad: list.length ? bad : '-' });
    }).catch(() => {});
    return () => { alive = false; ctrl.abort(); };
  }, [agentCfg, tw.range.start, tw.range.end]); // eslint-disable-line react-hooks/exhaustive-deps

  const manualRefresh = useCallback(() => {
    tw.refresh();
    if (!isSelf && cfgErr) setReloadTick((x) => x + 1);
  }, [tw, isSelf, cfgErr]);

  return (
    <>
      <Box sx={{ ...gridCols(4), mb: 2 }}>
        <StatCard tone="indigo" icon={STAT_ICONS.nodes} value={nodes.length} label="集群探测节点" />
        <StatCard tone="green" icon={STAT_ICONS.globe} value={agentCfg ? targets.length : '-'} label="当前监测目标" />
        <StatCard tone="yellow" icon={STAT_ICONS.clock} value={stats.delay} label={`平均延迟 (${tw.label})`} />
        <StatCard tone="red" icon={STAT_ICONS.warn} value={stats.bad} label={`异常目标 (${tw.label})`} />
      </Box>

      <Panel
        title="正向 Ping 监控"
        sub="点击图表查看历史曲线，支持自定义时间范围"
        actions={(
          <>
            {loading && <Spinner />}
            <Button size="small" variant="outlined" onClick={manualRefresh} sx={{ py: '4px', fontSize: 12.5, minWidth: 0 }}>刷新</Button>
          </>
        )}
      >
        <TimeToolbar tw={tw} />
        <Stack direction="row" flexWrap="wrap" gap={1} sx={{ mb: 2 }}>
          {nodes.map((n) => {
            const active = n.Addr === agent;
            return (
              <Chip key={n.Addr} label={n.Name} clickable onClick={() => setAgent(n.Addr)}
                sx={{
                  height: 30, fontSize: 12.5, borderRadius: 999, '@media (max-width:900px)': { height: 28, fontSize: 12 },
                  ...(active
                    ? { bgcolor: palette.primary, color: '#fff', '&:hover': { bgcolor: palette.primary } }
                    : { bgcolor: '#fff', border: `1px solid ${palette.border}`, color: palette.text2, '&:hover': { bgcolor: '#fff', borderColor: palette.primary2, color: palette.primary } }),
                }} />
            );
          })}
        </Stack>
        {cfgErr && !loading && (
          <EmptyState icon="⚠️">
            {cfgErr}
            <Box sx={{ mt: 1.5 }}><Button size="small" variant="outlined" onClick={() => setReloadTick((x) => x + 1)}>重试连接</Button></Box>
          </EmptyState>
        )}
        {agentCfg && targets.length === 0 && (
          <EmptyState icon="📡">当前节点没有配置监测目标，请到「系统配置 - 节点管理」中添加</EmptyState>
        )}
        <Box sx={cardGrid}>
          {agentCfg && targets.map((t) => {
            const tname = nodeName(agentCfg, t);
            const apiurl = base ? `${base}/api/ping.json?ip=${t}` : `/api/ping.json?ip=${t}`;
            return (
              <PingCard key={`${agent}|${t}`} title={`${agentCfg.Name} → ${tname}`} target={t} apiurl={apiurl} range={tw.range}
                onOpen={() => setChart({ title: `${agentCfg.Name} → ${tname} (${t})`, apiurl, start: tw.range.start, end: tw.range.end })} />
            );
          })}
        </Box>
      </Panel>
      <PingChartDialog chart={chart} onClose={() => setChart(null)} />
    </>
  );
}
