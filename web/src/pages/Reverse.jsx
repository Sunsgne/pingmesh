import { useEffect, useMemo, useState } from 'react';
import { Box, Button, Chip, Stack } from '@mui/material';
import { EmptyState, Panel } from '../components/ui';
import { cardGrid, PingCard } from '../components/PingCard';
import { TimeToolbar, useTimeWindow } from '../components/TimeFilter';
import PingChartDialog from '../components/PingChartDialog';
import { nodeBase, nodeName, sourceNodes } from '../api';
import { palette } from '../theme';

// 反向 Ping 监控: 选定一个被测目标节点，汇总全网「所有其他探测节点 → 该目标」的曲线，
// 用于快速判断是单条线路异常还是目标节点本身入向异常。
export default function Reverse({ config: rootCfg }) {
  const tw = useTimeWindow('reverse-time', 120);
  const nodes = useMemo(() => sourceNodes(rootCfg), [rootCfg]);
  const [target, setTarget] = useState(rootCfg.Addr);
  const [chart, setChart] = useState(null);

  // 预设时间窗按配置周期自动推进(后台暂停)
  useEffect(() => {
    const ms = Math.max(1, (rootCfg.Base && rootCfg.Base.Refresh) || 1) * 60 * 1000;
    const t = setInterval(() => {
      if (!document.hidden && !tw.custom) tw.refresh();
    }, ms);
    return () => clearInterval(t);
  }, [rootCfg.Base, tw.custom, tw.refresh]);

  const targetName = nodeName(rootCfg, target);
  // 找出所有把 target 列入探测目标(或排除自身)的源节点
  const sources = useMemo(() => nodes.filter((n) => {
    if (n.Addr === target) return false;
    if (Array.isArray(n.Ping) && n.Ping.length > 0) return n.Ping.includes(target);
    return true;
  }), [nodes, target]);

  return (
    <>
      <Panel
        title="反向 Ping 监控"
        sub="选择一个目标节点，查看各地探测节点到该目标的网络质量（其他节点 → 所选目标）"
        actions={(
          <Button size="small" variant="outlined" onClick={() => tw.refresh()} sx={{ py: '4px', fontSize: 12.5, minWidth: 0 }}>刷新</Button>
        )}
      >
        <TimeToolbar tw={tw} />
        <Stack direction="row" flexWrap="wrap" gap={1} sx={{ mb: 2, '@media (max-width:900px)': { gap: '6px' } }}>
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
                onOpen={() => setChart({ title: `${src.Name} → ${targetName} (${target})`, apiurl, start: tw.range.start, end: tw.range.end })}
              />
            );
          })}
        </Box>
        {sources.length === 0 && <EmptyState icon="📥">没有其他探测节点在监测 {targetName}</EmptyState>}
      </Panel>
      <PingChartDialog chart={chart} onClose={() => setChart(null)} />
    </>
  );
}
