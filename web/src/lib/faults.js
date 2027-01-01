import { useEffect, useState } from 'react';
import { getJSON } from '../api';

/** 当前未恢复的报警事件(服务端始终返回未恢复事件, 与查询时段无关); 用来显示「已持续多久」 */
export function useOpenEvents(tick) {
  const [events, setEvents] = useState([]);
  useEffect(() => {
    const ctrl = new AbortController();
    getJSON('/api/mesh/alerts.json?details=0', { timeout: 15000, signal: ctrl.signal })
      .then((r) => setEvents(((r && r.events) || []).filter((e) => e.open)))
      .catch(() => {});
    return () => ctrl.abort();
  }, [tick]);
  return events;
}

/** 链路对应的未恢复事件已持续的时长; 没有对应事件时返回空串, 不推测 */
export function lastedText(events, fromName, toName) {
  const key = `${fromName} → ${toName}`;
  const hit = events.find((e) => e.headline === key || (e.members || []).some((m) => !m.resolved && m.name === key));
  if (!hit) return '';
  const min = Math.floor((Date.now() - new Date(`${hit.opened.replace(' ', 'T')}+08:00`).getTime()) / 60000);
  if (!(min >= 0)) return '';
  if (min < 1) return '不到 1 分钟';
  if (min < 60) return `${min} 分钟`;
  if (min < 1440) return `${Math.floor(min / 60)} 小时 ${min % 60} 分钟`;
  return `${Math.floor(min / 1440)} 天 ${Math.floor((min % 1440) / 60)} 小时`;
}

/** 单向链路且两端对其他节点都无异常时, 把行列计数换成一句结论; 其余保留服务端原文 */
export function plainEvidence(s) {
  const counts = String(s.evidence || '').match(/\/ (\d+) 异常/g) || [];
  if (s.kind === 'link_uni' && counts.length >= 2 && counts.every((c) => c === '/ 0 异常')) return '两端到其他节点都正常，问题在这条线路上';
  return s.evidence;
}
