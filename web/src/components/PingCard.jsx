import { useEffect, useMemo, useState } from 'react';
import { Box, Card, CardActionArea, Skeleton, Stack, Typography } from '@mui/material';
import EChart from './EChart';
import { Badge, cardHover } from './ui';
import { miniChartOption } from '../charts';
import { asnLookup, asnShort, getJSON, lastMetric, pingUrlWithRange } from '../api';

export function lossTone(v) {
  if (v == null) return 'green';
  if (v >= 20) return 'red';
  if (v >= 5) return 'yellow';
  return 'green';
}

// 迷你卡片并发池(上限 6)，避免 17+ 张卡片同时扇出代理请求挤爆连接池
const CARD_MAX = 6;
let cardActive = 0;
const cardQueue = [];
function enqueueCardFetch(url, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })); return; }
    const job = { url, signal, resolve, reject };
    const pump = () => {
      while (cardActive < CARD_MAX && cardQueue.length) {
        const next = cardQueue.shift();
        if (next.signal && next.signal.aborted) {
          next.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          continue;
        }
        cardActive++;
        getJSON(next.url, { timeout: 20000, signal: next.signal })
          .then(next.resolve, next.reject)
          .finally(() => { cardActive--; pump(); });
      }
    };
    cardQueue.push(job);
    pump();
  });
}

/** 单条链路的历史序列, 走上面的并发池 */
export function usePingSeries(apiurl, range) {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!apiurl) return undefined;
    const ctrl = new AbortController();
    let alive = true;
    setFailed(false);
    enqueueCardFetch(pingUrlWithRange(apiurl, range.start, range.end), ctrl.signal)
      .then((d) => alive && setData(d))
      .catch((e) => {
        if (!alive || (e && e.name === 'AbortError')) return;
        setFailed(true);
      });
    return () => { alive = false; ctrl.abort(); };
  }, [apiurl, range.start, range.end]);
  return { data, failed };
}

/** 迷你曲线卡片(概览/反向 Ping 共用), 对应旧版 .ping-card */
export function PingCard({ title, target, apiurl, range, onOpen, extra = null, place = '', alarm = false }) {
  const { data, failed } = usePingSeries(apiurl, range);
  const [asn, setAsn] = useState(null);

  useEffect(() => {
    let alive = true;
    asnLookup(target).then((info) => alive && setAsn(info));
    return () => { alive = false; };
  }, [target]);

  const option = useMemo(() => miniChartOption(data), [data]);
  const m = data ? lastMetric(data.avgdelay, data.losspk) : { delay: '-', loss: '-', lossRaw: null };

  return (
    <Card sx={{ ...cardHover, cursor: 'pointer', ...(alarm && { borderColor: '#f3c6cc' }) }}>
      <CardActionArea onClick={onOpen} disableRipple sx={{ '& .MuiCardActionArea-focusHighlight': { display: 'none' } }}>
        <Stack direction="row" alignItems="baseline" gap={1} sx={{ px: 2, pt: 1.75, pb: 0.5 }}>
          <Typography noWrap sx={{ flex: 1, minWidth: 0, fontSize: 13.5, fontWeight: 600 }}>{title}</Typography>
          {place && <Typography component="span" sx={{ flex: 'none', fontSize: 12, color: 'text.disabled' }}>{place}</Typography>}
        </Stack>
        <Box sx={{ px: 0.5, height: 140, '@media (max-width:900px)': { height: 118 }, '@media (max-width:480px)': { height: 108 } }}>
          {data || failed ? <EChart option={option} height="100%" /> : (
            <Box sx={{ height: '100%', px: 1.5, py: 1.25, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', gap: 1 }}>
              <Skeleton variant="rounded" height="70%" sx={{ bgcolor: '#f1f5f9' }} animation="wave" />
              <Skeleton variant="text" width="100%" sx={{ bgcolor: '#f1f5f9' }} />
            </Box>
          )}
        </Box>
        <Stack direction="row" flexWrap="wrap" gap={0.75} sx={{ px: 2, pb: 1.75, pt: 0.5 }}>
          <Badge tone="gray" mono>{target}</Badge>
          <Badge tone="indigo">{failed ? '失败' : `${m.delay} ms`}</Badge>
          <Badge tone={lossTone(m.lossRaw)}>丢包率 {m.loss}</Badge>
          {extra}
          {asn && asn.asn && <Badge tone="gray" title={`AS${asn.asn} ${asn.holder} ${asn.prefix || ''}`}>{asnShort(asn)}</Badge>}
        </Stack>
      </CardActionArea>
    </Card>
  );
}

// 自适应网格: 卡片列表按最小宽度自动排列(宽屏更多列, 窄屏自动减列); 统计卡片手机上两列
export const gridCols = (n) => {
  if (n >= 4) {
    return {
      display: 'grid', gap: 2, gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))',
      '@media (max-width:720px)': { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 1.25 },
    };
  }
  return {
    display: 'grid', gap: 2, gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))`,
    '@media (max-width:1100px)': { gridTemplateColumns: n >= 3 ? 'repeat(2, minmax(0, 1fr))' : `repeat(${n}, minmax(0, 1fr))` },
    '@media (max-width:720px)': { gridTemplateColumns: '1fr', gap: 1.5 },
  };
};

// 曲线卡片列表: 按最小卡宽自动排列, 宽屏更多列
export const cardGrid = {
  display: 'grid', gap: 2, gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 340px), 1fr))',
  '@media (max-width:720px)': { gap: 1.5 },
};
