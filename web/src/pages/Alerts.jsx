import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, IconButton, Link, MenuItem,
  Radio, RadioGroup, Switch, Table, TableBody, TableCell, TableHead, TableRow, TextField, ToggleButton, ToggleButtonGroup, Typography,
} from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import { Badge, EmptyState, Panel, Spinner, ToolbarBox, ToolbarLabel, ResponsiveTable } from '../components/ui';
import MtrTable from '../components/MtrTable';
import { useConfirm, useToast } from '../components/Feedback';
import { dlocal, fmtBeijing, getJSON, nestedQs, nodeBase, nodeName, postForm, runPool } from '../api';
import { Topbar } from '../components/Shell';
import { ChannelsCard, ClusterCard } from './alerts/OpsCards';
import { useApp } from '../boot';
import { mono, palette } from '../theme';

const RANGES = [
  { v: 'today', label: '今天' }, { v: '24h', label: '近24小时' }, { v: '7d', label: '近7天' }, { v: 'custom', label: '自定义' },
];
const MUTE_OPTIONS = [
  { v: '60', label: '1 小时' }, { v: '360', label: '6 小时' }, { v: '1440', label: '24 小时' },
  { v: '4320', label: '3 天' }, { v: '10080', label: '7 天' },
];
const TYPE_TAGS = {
  delay: ['yellow', '延迟'], loss: ['red', '丢包率'], jitter: ['indigo', '抖动'], quality: ['gray', '质量异常'],
};
const PAGE_SIZE = 25;

const parseTs = (v) => new Date(String(v).replace(' ', 'T') + '+08:00').getTime();
function durationText(ev) {
  const sec = Math.max(0, Math.round(((ev.closed ? parseTs(ev.closed) : Date.now()) - parseTs(ev.opened)) / 1000));
  if (!Number.isFinite(sec)) return '-';
  const d = Math.floor(sec / 86400); const h = Math.floor((sec % 86400) / 3600); const m = Math.floor((sec % 3600) / 60);
  if (d) return `${d} 天 ${h} 小时`;
  if (h) return `${h} 小时 ${m} 分`;
  return m ? `${m} 分 ${sec % 60} 秒` : `${sec} 秒`;
}
function eventKind(ev) {
  if (ev.kind === 'probe') return '探针离线';
  const ss = ev.suspects || [];
  return ss.length ? ss[0].kind_label + (ss.length > 1 ? ` 等 ${ss.length} 处` : '') : '链路异常';
}
// 事件明细首行形如「A → B  丢包 3.3% ≥ 1%（观测 2 次）（窗口 60s / 规则 2 次）」, 列表里只留原因本身
function eventReason(ev) {
  const line = (ev.lines || [])[0] || '';
  const parts = line.split(/\s{2,}/);
  const body = parts.length > 1 ? parts.slice(1).join(' ') : line.replace(/^\S+ \([\d.]+\) /, '');
  return body.replace(/（窗口[^）]*）/g, '').replace(/（观测[^）]*）/g, '').trim() || '-';
}
const csvCell = (v) => {
  const t = String(v == null ? '' : v);
  // 以 = + - @ 开头的内容会被表格软件当公式执行, 前置单引号转成文本
  return `"${(/^[=+\-@]/.test(t) ? `'${t}` : t).replace(/"/g, '""')}"`;
};

const fmt = (d) => fmtBeijing(d, { seconds: true });
function rangeWindow(range, crStart, crEnd) {
  const now = new Date();
  if (range === 'today') return [fmt(now).substring(0, 10) + ' 00:00:00', fmt(now)];
  if (range === '24h') return [fmt(new Date(now.getTime() - 24 * 3600e3)), fmt(now)];
  if (range === '7d') return [fmt(new Date(now.getTime() - 7 * 3600e3 * 24)), fmt(now)];
  return [crStart.replace('T', ' ') + ':00', crEnd.replace('T', ' ') + ':59'];
}

// 告警数据存储在各源节点上: 只取配置了监测拓扑的节点
function sourceAgents(cfg) {
  return Object.values(cfg.Network || {}).filter((n) => (n.Topology || []).length > 0);
}

function typeLabel(t) {
  if (!t) return '未知';
  return String(t).split('+').map((p) => (TYPE_TAGS[p] ? TYPE_TAGS[p][1] : p)).join('+');
}
function AlertTypes({ type }) {
  if (!type) return <Badge tone="gray">未知</Badge>;
  return String(type).split('+').map((p, i) => {
    const [tone, label] = TYPE_TAGS[p] || ['gray', p];
    return <Badge key={i} tone={tone} sx={{ m: '0 4px 2px 0' }}>{label}</Badge>;
  });
}
function reasonText(r) {
  let reason = r.Reason || '';
  if (!reason && (r.AvgDelay || r.Loss || r.Jitter)) {
    reason = '延迟 ' + Number(r.AvgDelay || 0).toFixed(1) + 'ms / 丢包率 ' + Number(r.Loss || 0).toFixed(1) + '% / 抖动 ' + Number(r.Jitter || 0).toFixed(1) + 'ms';
  }
  return reason;
}
function parseHops(s) {
  try { return JSON.parse(s); } catch (e) { return null; }
}

const muted = { color: palette.text3 };
const tableSx = {
  '& tbody tr:last-child td': { borderBottom: 'none' },
  '& td': { verticalAlign: 'middle', lineHeight: 'normal' },
};
const btnSm = {
  px: '10px', py: '5px', fontSize: 12.5, lineHeight: 'normal', borderRadius: '7px', minWidth: 0,
  borderColor: palette.border, color: palette.text2, bgcolor: '#fff',
};
const textareaSx = { '& textarea': { fontFamily: mono, fontSize: 12.5, lineHeight: 1.6, height: '38px !important', resize: 'vertical' }, '& .MuiOutlinedInput-root': { p: '9px 12px' } };

function FieldLabel({ children }) {
  return <Typography component="label" sx={{ display: 'block', fontSize: 13, fontWeight: 600, color: palette.text2, mb: '6px' }}>{children}</Typography>;
}

function Pager({ page, total, onPage }) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (pages <= 1) return null;
  return (
    <Box sx={{
      display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 1,
      px: 2, py: 1.25, borderTop: `1px solid ${palette.border}`, fontSize: 12.5, color: palette.text2,
    }}>
      <span>共 {total} 条 · 第 {page} / {pages} 页</span>
      <Button variant="outlined" size="small" sx={btnSm} disabled={page <= 1} onClick={() => onPage(page - 1)}>上一页</Button>
      <Button variant="outlined" size="small" sx={btnSm} disabled={page >= pages} onClick={() => onPage(page + 1)}>下一页</Button>
    </Box>
  );
}

function SpDialog({ open, onClose, title, children, actions, wide = false, bodySx }) {
  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth={false} PaperProps={{ sx: { maxWidth: wide ? 1240 : 580, m: { xs: '3vh 10px', md: '6vh 16px' } } }}>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', borderBottom: `1px solid ${palette.border}`, py: 2, px: 2.5 }}>
        <Box component="span" sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</Box>
        <IconButton size="small" onClick={onClose} aria-label="关闭"><CloseIcon fontSize="small" /></IconButton>
      </DialogTitle>
      <DialogContent sx={{ p: { xs: '14px !important', md: '20px !important' }, ...bodySx }}>{children}</DialogContent>
      {actions && <DialogActions sx={{ px: 2.5, py: 1.75, gap: 1.25, borderTop: `1px solid ${palette.border}`, '& > :not(style) ~ :not(style)': { ml: 0 } }}>{actions}</DialogActions>}
    </Dialog>
  );
}

export default function Alerts({ user, config: cfg, isAdmin }) {
  const toast = useToast();
  const confirm = useConfirm();
  const { navigate, updateConfig } = useApp();
  const timeout = Math.max(((cfg.Base && cfg.Base.Timeout) || 5) * 1000, 10000);
  const [alertMasterOn, setAlertMasterOn] = useState(() => !(cfg.Base && cfg.Base.Alertenabled === -1));
  const [switchBusy, setSwitchBusy] = useState(false);

  useEffect(() => {
    setAlertMasterOn(!(cfg.Base && cfg.Base.Alertenabled === -1));
  }, [cfg]);

  const mailReady = !!(cfg.Alert && cfg.Alert.EmailHost && cfg.Alert.SendEmailAccount && cfg.Alert.RevcEmailList);

  const toggleAlertSwitch = async (nextOn) => {
    if (!nextOn) {
      const ok = await confirm('暂停全局告警通知', '关闭总开关后，所有通道（企微/钉钉/飞书/Webhook/邮件）都将暂停推送，但故障检测与历史记录仍继续保存。确定暂停吗？');
      if (!ok) return;
    }
    setSwitchBusy(true);
    postForm('/api/alert/switch.json', { enabled: nextOn ? '1' : '0' })
      .then((res) => {
        if (res && res.status === 'true') {
          const on = !!res.enabled;
          setAlertMasterOn(on);
          if (updateConfig) {
            updateConfig({ ...cfg, Base: { ...(cfg.Base || {}), Alertenabled: on ? 1 : -1 } });
          }
          toast(res.info || (on ? '告警总开关已开启' : '告警总开关已关闭'), 'ok');
        } else {
          toast((res && res.info) || '切换失败', 'err');
        }
      })
      .catch(() => toast('请求失败', 'err'))
      .finally(() => setSwitchBusy(false));
  };
  const [range, setRange] = useState('today');
  const [crStart, setCrStart] = useState('');
  const [crEnd, setCrEnd] = useState('');
  const [rows, setRows] = useState([]);
  const [events, setEvents] = useState([]);
  const [eventOpen, setEventOpen] = useState(null);
  const [showLinks, setShowLinks] = useState(false);
  const [statusFilter, setStatusFilter] = useState('all'); // 'all' | 'open' | 'closed'
  const [count, setCount] = useState(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [evPage, setEvPage] = useState(1);
  const [linkPage, setLinkPage] = useState(1);
  const [mutes, setMutes] = useState([]);
  const [mtr, setMtr] = useState(null);
  const [ackRow, setAckRow] = useState(null);
  const [ackEvent, setAckEvent] = useState(null);
  const [ackReason, setAckReason] = useState('');
  const [muteRow, setMuteRow] = useState(null);
  const [muteScope, setMuteScope] = useState('global'); // 'global' | 'link' | 'node'
  const [muteTargetInput, setMuteTargetInput] = useState('');
  const [muteReason, setMuteReason] = useState('');
  const [muteMinutes, setMuteMinutes] = useState('1440');
  const alertSeq = useRef(0);
  const muteSeq = useRef(0);
  const alertCtrl = useRef(null);
  const muteCtrl = useRef(null);
  const crRef = useRef({ crStart, crEnd });
  crRef.current = { crStart, crEnd };

  const allNodes = useMemo(() => Object.values(cfg.Network || {}).sort((a, b) => (a.Name || a.Addr).localeCompare(b.Name || b.Addr)), [cfg]);

  // 一键跳转到故障发生窗口的 Pingmesh 矩阵回溯视图（前后各扩 10 分钟）
  const exportCsv = () => {
    const head = ['事件', '故障位置', '类型', '触发原因', '级别', '状态', '开始时间', '恢复时间', '持续时间', '处理说明'];
    const body = eventView.map((ev) => [`#${ev.id}`, ev.headline, eventKind(ev), eventReason(ev), ev.severity === 'warning' ? '警告' : '严重',
      ev.open ? '未恢复' : '已恢复', ev.opened, ev.closed || '', durationText(ev), ev.ack_reason || '']);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff' + [head, ...body].map((x) => x.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
    a.download = `pingmesh-alerts-${fmtBeijing(new Date()).replace(/[ :]/g, '-')}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const replayInMatrix = (ev) => {
    const sMs = parseTs(ev.opened) - 10 * 60000;
    const eMs = (ev.closed ? parseTs(ev.closed) : Date.now()) + 10 * 60000;
    const sStr = fmtBeijing(new Date(sMs));
    const eStr = fmtBeijing(new Date(Math.min(eMs, Date.now())));
    setEventOpen(null);
    navigate(`/pingmesh.html?start=${encodeURIComponent(sStr)}&end=${encodeURIComponent(eStr)}`);
  };

  const loadMutes = useCallback(() => {
    const seq = ++muteSeq.current;
    if (muteCtrl.current) muteCtrl.current.abort();
    const ctrl = new AbortController();
    muteCtrl.current = ctrl;
    const agents = sourceAgents(cfg);
    const globalP = getJSON('/api/globalmute.json?action=list', { timeout, signal: ctrl.signal })
      .then((res) => (res && res.mutes ? res.mutes : []).map((m) => ({ ...m, _global: true, _from: '', _fromname: '全网' })))
      .catch(() => []);
    const nodeP = runPool(agents, 6, async (n) => {
      const base = nodeBase(cfg, n.Addr);
      try {
        const res = await getJSON(base + '/api/mute.json' + nestedQs(base, '?action=list'), { timeout, signal: ctrl.signal });
        return (res.mutes || []).map((m) => ({ ...m, _global: false, _from: res.from || n.Addr, _fromname: res.fromname || n.Name }));
      } catch (e) {
        return [];
      }
    }, { signal: ctrl.signal });
    Promise.all([globalP, nodeP]).then(([gm, lists]) => {
      if (seq === muteSeq.current && !ctrl.signal.aborted) setMutes([...gm, ...lists.flat()]);
    });
  }, [cfg, timeout]);

  const getdata = useCallback((rg, { fresh = false } = {}) => {
    const seq = ++alertSeq.current;
    if (alertCtrl.current) alertCtrl.current.abort();
    const ctrl = new AbortController();
    alertCtrl.current = ctrl;
    const agents = sourceAgents(cfg);
    setRows([]);
    setEvPage(1);
    setLinkPage(1);
    setLoading(true);
    const win = rangeWindow(rg, crRef.current.crStart, crRef.current.crEnd);
    const qs = '?start=' + encodeURIComponent(win[0]) + '&end=' + encodeURIComponent(win[1]);

    // 优先走单一 BFF /api/mesh/alerts.json（把 ~38 次浏览器并发扇出降为 1 次 gzip 请求）
    getJSON('/api/mesh/alerts.json' + qs + (fresh ? '&fresh=1' : ''), { timeout: Math.max(timeout, 15000), signal: ctrl.signal })
      .then((res) => {
        if (seq !== alertSeq.current || ctrl.signal.aborted) return;
        if (res && res.status === 'true') {
          const evs = res.events || [];
          const details = res.details || [];
          const gm = (res.globalMutes || []).map((m) => ({ ...m, _global: true, _from: '', _fromname: '全网' }));
          const nm = (res.mutes || []).map((m) => ({ ...m, _global: false, _from: m._agent || '', _fromname: m._agentName || m._agent || '' }));
          setEvents(evs);
          setRows(details);
          setCount(details.length);
          setMutes([...gm, ...nm]);
          setLoading(false);
          return;
        }
        throw new Error('fallback');
      })
      .catch((e) => {
        if (seq !== alertSeq.current || (e && e.name === 'AbortError' && ctrl.signal.aborted)) return;
        // 降级路径（兼容旧版本后端）
        runPool(agents, 6, async (n) => {
          const base = nodeBase(cfg, n.Addr);
          try {
            const result = await getJSON(base + '/api/alert.json' + nestedQs(base, qs), { timeout, signal: ctrl.signal });
            return (result && result[1]) || [];
          } catch (err) {
            return [];
          }
        }, { signal: ctrl.signal }).then((lists) => {
          if (seq !== alertSeq.current || ctrl.signal.aborted) return;
          const all = lists.flat();
          all.sort((a, b) => (a.Logtime < b.Logtime ? 1 : -1));
          setRows(all);
          setCount(all.length);
          setLoading(false);
        });
        getJSON('/api/alertevents.json' + qs, { timeout, signal: ctrl.signal })
          .then((res) => { if (seq === alertSeq.current && !ctrl.signal.aborted) setEvents((res && res.events) || []); })
          .catch(() => { if (seq === alertSeq.current && !ctrl.signal.aborted) setEvents([]); });
        loadMutes();
      });
  }, [cfg, timeout, loadMutes]);

  useEffect(() => {
    getdata('today');
    return () => {
      if (alertCtrl.current) alertCtrl.current.abort();
      if (muteCtrl.current) muteCtrl.current.abort();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const pickRange = (v) => {
    setRange(v);
    if (v === 'custom') {
      if (!crStart) {
        setCrStart(dlocal(new Date(Date.now() - 24 * 3600e3)));
        setCrEnd(dlocal(new Date()));
      }
      return;
    }
    getdata(v);
  };
  const applyCustom = () => {
    if (!crStart || !crEnd || crStart >= crEnd) { toast('请选择正确的起止时间', 'err'); return; }
    getdata('custom');
  };

  const view = useMemo(() => rows.map((r) => {
    const reason = reasonText(r);
    const blob = [r.Fromname, r.Fromip, r.Targetname, r.Targetip, r.Ackreason, r.AlertType, typeLabel(r.AlertType), reason, r.Tag || '']
      .map((x) => (x == null ? '' : x)).join(' ').toLowerCase();
    return { r, reason, blob };
  }), [rows]);
  const q = query.trim().toLowerCase();
  const filteredLinks = useMemo(() => (q === '' ? view : view.filter((v) => v.blob.indexOf(q) >= 0)), [view, q]);
  const eventView = useMemo(() => events.filter((ev) => {
    if (statusFilter === 'open' && !ev.open) return false;
    if (statusFilter === 'closed' && ev.open) return false;
    if (q === '') return true;
    const blob = [ev.id, ev.headline, ev.judgment, ev.ack_reason, ...(ev.lines || []), ...(ev.members || []).map((m) => m.name)]
      .filter(Boolean).join(' ').toLowerCase();
    return blob.indexOf(q) >= 0;
  }), [events, q, statusFilter]);
  useEffect(() => { setEvPage(1); setLinkPage(1); }, [q, statusFilter]);

  const pagedEvents = useMemo(() => eventView.slice((evPage - 1) * PAGE_SIZE, evPage * PAGE_SIZE), [eventView, evPage]);
  const pagedLinks = useMemo(() => filteredLinks.slice((linkPage - 1) * PAGE_SIZE, linkPage * PAGE_SIZE), [filteredLinks, linkPage]);
  const linksVisible = showLinks || (!loading && events.length === 0 && count > 0);

  // 链路级确认（同步通知主节点停止对应事件催办）
  const openAck = (r) => { setAckEvent(null); setAckRow(r); setAckReason(''); };
  const openEventAck = (ev) => { setAckRow(null); setAckEvent(ev); setAckReason(''); };
  const saveAck = () => {
    const reason = ackReason.trim();
    if (!reason) { toast('请填写处理说明', 'err'); return; }
    if (ackEvent) {
      postForm('/api/alertevent/ack.json', { id: ackEvent.id, reason })
        .then((res) => {
          if (res.status === 'true') {
            toast('事件已确认，24 小时内停止催办', 'ok');
            setAckEvent(null);
            setEventOpen(null);
            getdata(range);
          } else {
            toast(res.info || '确认失败', 'err');
          }
        })
        .catch(() => toast('请求失败', 'err'));
      return;
    }
    const base = nodeBase(cfg, ackRow.Fromip);
    const qs = '?id=' + ackRow.Id + '&reason=' + encodeURIComponent(reason) + '&by=' + encodeURIComponent(user.username);
    getJSON(base + '/api/alertack.json' + nestedQs(base, qs)).then((res) => {
      if (res.status === 'true') {
        if (isAdmin) {
          postForm('/api/alertevent/ack.json', { from: ackRow.Fromip, target: ackRow.Targetip, reason }).catch(() => {});
        }
        toast('已确认', 'ok');
        setAckRow(null);
        getdata(range);
      } else {
        toast(res.info || '确认失败', 'err');
      }
    }).catch(() => toast('请求失败', 'err'));
  };

  // 屏蔽（支持全网目标/全网链路/单节点）
  const openMute = (r) => {
    setMuteRow(r);
    setMuteScope(isAdmin ? 'global' : 'node');
    setMuteTargetInput(r ? r.Targetip : (allNodes[0] ? allNodes[0].Addr : ''));
    setMuteReason('');
  };
  // ?mute=源IP|目标IP 由矩阵侧边详情的「屏蔽」带入
  useEffect(() => {
    const [f, t] = (new URLSearchParams(window.location.search).get('mute') || '').split('|');
    const net = cfg.Network || {};
    if (!isAdmin || !net[f] || !net[t]) return;
    openMute({ Fromip: f, Fromname: nodeName(cfg, f), Targetip: t, Targetname: nodeName(cfg, t) });
    setMuteScope('link');
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const openGlobalMuteModal = () => {
    setMuteRow({ _manual: true });
    setMuteScope('global');
    setMuteTargetInput(allNodes[0] ? allNodes[0].Addr : '');
    setMuteReason('');
  };
  const saveMute = () => {
    const reason = muteReason.trim();
    if (!reason) { toast('请填写屏蔽原因', 'err'); return; }
    if (muteScope === 'global' || muteScope === 'link') {
      const targetKey = muteScope === 'link' && muteRow && !muteRow._manual
        ? `${muteRow.Fromip}|${muteRow.Targetip}`
        : (muteRow && !muteRow._manual ? muteRow.Targetip : muteTargetInput.trim());
      if (!targetKey) { toast('请选择或填写屏蔽目标', 'err'); return; }
      postForm('/api/globalmute.json', { action: 'add', target: targetKey, minutes: muteMinutes, reason })
        .then((res) => {
          if (res.status === 'true') {
            toast('全网已屏蔽至 ' + res.muteduntil, 'ok');
            setMuteRow(null);
            loadMutes();
          } else {
            toast(res.info || '屏蔽失败', 'err');
          }
        }).catch(() => toast('请求失败', 'err'));
      return;
    }
    const base = nodeBase(cfg, muteRow.Fromip);
    const qs = '?action=add&target=' + encodeURIComponent(muteRow.Targetip) +
      '&minutes=' + muteMinutes +
      '&reason=' + encodeURIComponent(reason) + '&by=' + encodeURIComponent(user.username);
    getJSON(base + '/api/mute.json' + nestedQs(base, qs)).then((res) => {
      if (res.status === 'true') {
        toast('已屏蔽至 ' + res.muteduntil, 'ok');
        setMuteRow(null);
        loadMutes();
      } else {
        toast(res.info || '屏蔽失败', 'err');
      }
    }).catch(() => toast('请求失败', 'err'));
  };

  const unmute = (m) => {
    if (m._global) {
      postForm('/api/globalmute.json', { action: 'del', target: m.target }).then((res) => {
        if (res.status === 'true') { toast('已解除全网屏蔽', 'ok'); loadMutes(); } else toast(res.info || '操作失败', 'err');
      }).catch(() => toast('操作失败', 'err'));
      return;
    }
    const base = nodeBase(cfg, m._from);
    const qs = '?action=del&target=' + encodeURIComponent(m.target);
    getJSON(base + '/api/mute.json' + nestedQs(base, qs)).then((res) => {
      if (res.status === 'true') { toast('已解除屏蔽', 'ok'); loadMutes(); } else toast(res.info || '操作失败', 'err');
    }).catch(() => toast('操作失败', 'err'));
  };

  const formatMuteTarget = (m) => {
    if (m.target && m.target.indexOf('|') > 0) {
      const [f, t] = m.target.split('|');
      return `${nodeName(cfg, f)} → ${nodeName(cfg, t)}`;
    }
    return m.targetname || nodeName(cfg, m.target) || m.target;
  };

  return (
    <>
      <Topbar>
        <span className="text-[13px] text-secondary">报警通知{switchBusy ? '：同步中' : alertMasterOn ? '' : '：已暂停'}</span>
        <Switch checked={alertMasterOn} disabled={switchBusy || !isAdmin} onChange={(_, v) => toggleAlertSwitch(v)} inputProps={{ 'aria-label': '报警通知总开关' }}
          title={isAdmin ? '关闭后所有渠道都不再发送，故障检测和记录照常' : '仅管理员可切换'} />
      </Topbar>
      {!alertMasterOn && (
        <Box sx={{ mb: 1.75, px: 2, py: 1.25, borderRadius: '10px', border: '1px solid #f3c6cc', bgcolor: palette.redSoft, color: palette.red, fontSize: 13 }}>
          报警通知已全部暂停。故障检测和下面的记录照常，但不会发送任何消息。
        </Box>
      )}

      {mutes.length > 0 && (
        <Panel flat sx={{ mb: 2 }} title={<>屏蔽中的目标 <Badge tone="yellow">{mutes.length} 个</Badge></>}
          sub="屏蔽期间仍记录告警，但不发送任何通知；全网屏蔽会自动同步至备机，到期自动恢复"
          actions={isAdmin && (
            <Button variant="outlined" size="small" sx={btnSm} onClick={openGlobalMuteModal}>新增全网屏蔽</Button>
          )}>
          <ResponsiveTable sx={{ px: { xs: '10px', sm: 0 } }}>
            <Table sx={tableSx}>
              <TableHead>
                <TableRow>
                  <TableCell>范围</TableCell><TableCell>源节点</TableCell><TableCell>目标</TableCell><TableCell>屏蔽至</TableCell>
                  <TableCell>原因</TableCell><TableCell>操作人</TableCell><TableCell sx={{ width: 90 }}>操作</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {mutes.map((m, i) => (
                  <TableRow hover key={`${m._global ? 'G' : m._from}|${m.target}|${i}`}>
                    <TableCell>{m._global ? <Badge tone="indigo">全网</Badge> : <Badge tone="gray">单节点</Badge>}</TableCell>
                    <TableCell>{m._global ? <Box component="span" sx={muted}>全部源节点</Box> : (m._fromname || m._from)}</TableCell>
                    <TableCell>
                      <b>{formatMuteTarget(m)}</b>{' '}
                      <Box component="span" sx={{ ...muted, fontFamily: mono, fontSize: 11 }}>{m.target}</Box>
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>{m.muteduntil}</TableCell>
                    <TableCell>{m.reason || '-'}</TableCell>
                    <TableCell>{m.createdby || '-'}</TableCell>
                    <TableCell>
                      {(!m._global || isAdmin) && (
                        <Button variant="outlined" size="small" onClick={() => unmute(m)}
                          sx={{ ...btnSm, color: palette.red, borderColor: '#fecaca', '&:hover': { bgcolor: palette.redSoft, color: palette.red, borderColor: '#fecaca' } }}>解除</Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </ResponsiveTable>
        </Panel>
      )}

      <Panel
        title={<>事件 {events.length > 0 && <Badge tone="gray">{events.length}</Badge>}</>}
        sub="编号与收到的通知一致"
        actions={(
          <>
            {loading && <Spinner />}
            {isAdmin && mutes.length === 0 && (
              <Button variant="outlined" size="small" sx={btnSm} onClick={openGlobalMuteModal}>新增全网屏蔽</Button>
            )}
            <Button variant="outlined" size="small" sx={btnSm} disabled={eventView.length === 0} onClick={exportCsv}>导出 CSV</Button>
            <Button variant="outlined" size="small" sx={btnSm} onClick={() => setShowLinks((v) => !v)}>
              {linksVisible ? '收起链路明细' : `链路明细${count > 0 ? ` (${count})` : ''}`}
            </Button>
          </>
        )}
        bodySx={{ pt: '14px', pb: { xs: '14px', md: 2.25 }, px: { xs: '14px', md: 2.25 } }}
      >
        <ToolbarBox sx={{ flexWrap: 'nowrap', overflowX: 'auto', '@media (max-width:600px)': { flexWrap: 'wrap', overflowX: 'visible', '& > *': { width: '100%' } } }}>
          <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', minWidth: 0 }}>
            <Box sx={{ display: { xs: 'none', md: 'inline' } }}><ToolbarLabel>范围</ToolbarLabel></Box>
            <ToggleButtonGroup exclusive size="small" value={range} sx={{ flexShrink: 0, flexWrap: 'nowrap' }}>
              {RANGES.map((o) => <ToggleButton key={o.v} value={o.v} onClick={() => pickRange(o.v)} sx={{ py: '6px', lineHeight: 'normal' }}>{o.label}</ToggleButton>)}
            </ToggleButtonGroup>
            {range === 'custom' && (
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25 }}>
                <TextField size="small" type="datetime-local" value={crStart} onChange={(e) => setCrStart(e.target.value)}
                  sx={{ width: 185, '& input': { p: '6px 8px' } }} />
                <Box component="span" sx={muted}>~</Box>
                <TextField size="small" type="datetime-local" value={crEnd} onChange={(e) => setCrEnd(e.target.value)}
                  sx={{ width: 185, '& input': { p: '6px 8px' } }} />
                <Button variant="contained" size="small" onClick={applyCustom} sx={{ ...btnSm, color: '#fff', flexShrink: 0 }}>查询</Button>
              </Box>
            )}
          </Box>
          <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
            <Box sx={{ display: { xs: 'none', md: 'inline' } }}><ToolbarLabel>状态</ToolbarLabel></Box>
            <ToggleButtonGroup exclusive size="small" value={statusFilter} onChange={(_, v) => v && setStatusFilter(v)} sx={{ flexShrink: 0 }}>
              <ToggleButton value="all" sx={{ py: '6px', lineHeight: 'normal' }}>全部</ToggleButton>
              <ToggleButton value="open" sx={{ py: '6px', lineHeight: 'normal' }}>进行中</ToggleButton>
              <ToggleButton value="closed" sx={{ py: '6px', lineHeight: 'normal' }}>已恢复</ToggleButton>
            </ToggleButtonGroup>
          </Box>
          <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
            <Box sx={{ display: { xs: 'none', md: 'inline' } }}><ToolbarLabel>筛选</ToolbarLabel></Box>
            <TextField size="small" value={query} placeholder="节点 / 事件编号..." onChange={(e) => setQuery(e.target.value)}
              sx={{ width: 'min(220px,100%)', '@media (max-width:600px)': { width: '100%' } }} />
          </Box>
        </ToolbarBox>
        <ResponsiveTable sx={{ mx: { xs: '-14px', md: '-18px' } }}>
          <Table sx={tableSx}>
            <TableHead>
              <TableRow>
                <TableCell>事件</TableCell><TableCell>故障位置</TableCell><TableCell>类型</TableCell><TableCell>触发原因</TableCell>
                <TableCell>状态</TableCell><TableCell>开始时间</TableCell><TableCell>持续时间</TableCell><TableCell sx={{ width: 130 }}>操作</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {pagedEvents.map((ev) => (
                <TableRow hover key={ev.id}>
                  <TableCell sx={{ fontFamily: mono, fontSize: 12.5, whiteSpace: 'nowrap', color: palette.text2 }}>#{ev.id}</TableCell>
                  <TableCell sx={{ fontWeight: 600, minWidth: 180 }}>{ev.headline}</TableCell>
                  <TableCell sx={{ color: palette.text2, whiteSpace: 'nowrap' }}>{eventKind(ev)}</TableCell>
                  <TableCell title={(ev.lines || []).join('\n')}>{eventReason(ev)}</TableCell>
                  <TableCell>
                    <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, flexWrap: 'wrap' }}>
                      {ev.open ? <Badge tone={ev.severity === 'warning' ? 'yellow' : 'red'} dot>未恢复</Badge> : <Badge tone="gray">已恢复</Badge>}
                      {ev.open && ev.links > 1 && <Box component="span" sx={{ ...muted, fontSize: 12 }}>{ev.recovered} / {ev.links}</Box>}
                      {ev.acked && <Badge tone="indigo" title={`${ev.ack_by || ''} ${ev.ack_reason || ''}`.trim()}>已确认</Badge>}
                    </Box>
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap', color: palette.text2, fontVariantNumeric: 'tabular-nums' }}>{ev.opened}</TableCell>
                  <TableCell title={ev.closed ? `恢复于 ${ev.closed}` : ''} sx={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{durationText(ev)}</TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    <Link component="button" underline="none" onClick={() => setEventOpen(ev)}
                      sx={{ fontSize: 13.5, color: palette.primary, mr: 1.25 }}>查看</Link>
                    <Link component="button" underline="none" onClick={() => replayInMatrix(ev)}
                      sx={{ fontSize: 12.5, color: palette.text2, mr: 1.25, '&:hover': { color: palette.primary } }}>矩阵回溯</Link>
                    {isAdmin && ev.open && !ev.acked && (
                      <Button variant="outlined" size="small" sx={btnSm} onClick={() => openEventAck(ev)}>确认</Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {events.length === 0 && !loading && (
            <EmptyState>该时间范围内没有报警事件。链路级的历史记录在「链路明细」里。</EmptyState>
          )}
          <Pager page={evPage} total={eventView.length} onPage={setEvPage} />
        </ResponsiveTable>
      </Panel>

      {linksVisible && (
        <Panel
          sx={{ mt: 2 }}
          title={<>链路明细 {count > 0 && <Badge tone="gray">{filteredLinks.length}{filteredLinks.length !== count ? ` / ${count}` : ''} 条</Badge>}</>}
          sub="各探测节点自己记下的每一格，用于确认和屏蔽；通知和上面的事件按这一批合并"
          bodySx={{ pt: '14px', pb: { xs: '14px', md: 2.25 }, px: { xs: '14px', md: 2.25 } }}
        >
          <ResponsiveTable sx={{ mx: { xs: '-14px', md: '-18px' } }}>
            <Table sx={tableSx}>
              <TableHead>
                <TableRow>
                  <TableCell>报警时间</TableCell><TableCell>链路</TableCell><TableCell>类型 / 原因</TableCell><TableCell>Tag</TableCell>
                  <TableCell>状态</TableCell><TableCell sx={{ width: 70 }}>MTR</TableCell><TableCell sx={{ width: 180 }}>操作</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {pagedLinks.map(({ r, reason }, i) => {
                  const occur = parseInt(r.Occur, 10) || 0;
                  return (
                    <TableRow hover key={`${r.Fromip}|${r.Id}|${i}`}>
                      <TableCell sx={{ whiteSpace: 'nowrap' }}>{r.Logtime}</TableCell>
                      <TableCell>
                        <b>{r.Fromname}</b> <Box component="span" sx={muted}>&rarr;</Box> <b>{r.Targetname}</b>
                        <Box sx={{ ...muted, fontFamily: mono, fontSize: 11 }}>{r.Fromip} &rarr; {r.Targetip}</Box>
                      </TableCell>
                      <TableCell sx={{ minWidth: 160 }}>
                        <AlertTypes type={r.AlertType} />
                        {reason && <Box sx={{ ...muted, fontSize: 12, mt: '4px', maxWidth: 320, lineHeight: 1.35 }}>{reason}</Box>}
                      </TableCell>
                      <TableCell sx={{ maxWidth: 220 }}>
                        {r.Tag ? (
                          <>
                            <Box component="span" title="相同链路+相同类型的故障共用此 Tag" sx={{
                              display: 'inline-block', maxWidth: '100%', p: '3px 8px', borderRadius: '6px', bgcolor: '#f1f5f9', color: '#334155',
                              fontFamily: mono, fontSize: 11.5, lineHeight: 1.35, wordBreak: 'break-all', border: `1px solid ${palette.border}`,
                            }}>{r.Tag}</Box>
                            {occur > 1 && <Box sx={{ ...muted, fontSize: 11, mt: '3px' }}>复发 <b>{occur}</b> 次</Box>}
                          </>
                        ) : <Box component="span" sx={muted}>-</Box>}
                      </TableCell>
                      <TableCell>
                        {r.Ack ? (
                          <>
                            <Badge tone="green" title={(r.Ackby || '') + ' ' + (r.Acktime || '')}>已确认</Badge>
                            {r.Ackreason && <Box sx={{ ...muted, fontSize: 11, maxWidth: 260 }}>{r.Ackreason}</Box>}
                          </>
                        ) : <Badge tone="red" dot>未确认</Badge>}
                      </TableCell>
                      <TableCell>
                        <Link component="button" underline="none" onClick={() => setMtr({ hops: parseHops(r.Tracert), targetIp: r.Targetip })}
                          sx={{ fontSize: 13.5, color: palette.primary, verticalAlign: 'baseline', '&:hover': { color: palette.primary2 } }}>查看</Link>
                      </TableCell>
                      <TableCell sx={{ whiteSpace: 'nowrap' }}>
                        {!r.Ack && <><Button variant="outlined" size="small" sx={btnSm} onClick={() => openAck(r)}>确认</Button>{' '}</>}
                        <Button variant="outlined" size="small" sx={btnSm} onClick={() => openMute(r)}>屏蔽</Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            {count === 0 && (
              <EmptyState>
                <Box sx={{ fontSize: 28, opacity: 0.5, mb: 1.25 }}>○</Box>
                该时间范围内没有报警记录
              </EmptyState>
            )}
            <Pager page={linkPage} total={filteredLinks.length} onPage={setLinkPage} />
          </ResponsiveTable>
        </Panel>
      )}

      {isAdmin && (
        <div className="mt-3.5 grid grid-cols-[1.3fr_1fr] items-start gap-3.5 max-[1000px]:grid-cols-1">
          <ClusterCard onRoute={navigate} />
          <ChannelsCard cfg={cfg} mailReady={mailReady} onRoute={navigate} />
        </div>
      )}

      <SpDialog open={!!eventOpen} onClose={() => setEventOpen(null)} title={eventOpen ? `#${eventOpen.id}` : ''} wide
        actions={eventOpen ? (
          <>
            <Button variant="outlined" onClick={() => replayInMatrix(eventOpen)}>在矩阵中回溯该时段 →</Button>
            {isAdmin && eventOpen.open && !eventOpen.acked && (
              <Button variant="contained" onClick={() => openEventAck(eventOpen)}>确认并停止催办</Button>
            )}
          </>
        ) : null}>
        {eventOpen && (
          <Box>
            <Box sx={{ fontSize: 18, fontWeight: 700, mb: 1.5 }}>
              {eventOpen.kind === 'probe' && <Badge tone="orange" sx={{ mr: 1 }}>探针离线</Badge>}
              {eventOpen.headline}
            </Box>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, mb: 2, flexWrap: 'wrap' }}>
              {eventOpen.open ? <Badge tone="red" dot>未恢复</Badge> : <Badge tone="green">已恢复</Badge>}
              {eventOpen.acked && (
                <Badge tone="indigo">
                  已确认{eventOpen.ack_by ? ` (${eventOpen.ack_by})` : ''}{eventOpen.ack_until ? ` · 停止催办至 ${eventOpen.ack_until}` : ''}
                </Badge>
              )}
              <Box sx={{ color: palette.text2, fontSize: 13 }}>{eventOpen.recovered} / {eventOpen.links} 条链路</Box>
              <Box sx={{ color: palette.text3, fontSize: 12.5 }}>{eventOpen.opened}{eventOpen.closed ? ` → ${eventOpen.closed}` : ''}</Box>
            </Box>
            {eventOpen.ack_reason && (
              <Box sx={{ mb: 2, px: 1.5, py: 1, borderRadius: '8px', bgcolor: '#f1f3f5', fontSize: 13, color: palette.text2 }}>
                处理说明：{eventOpen.ack_reason}
              </Box>
            )}
            {(eventOpen.suspects || []).length > 0 ? (
              <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 1, mb: 2 }}>
                {eventOpen.suspects.map((s, idx) => (
                  <Box key={idx} sx={{ px: 1.5, py: 1.25, borderRadius: '8px', bgcolor: '#fff5f5', border: '1px solid #fecaca' }}>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap', mb: 0.5 }}>
                      <Badge tone={s.kind === 'node_both' || s.kind === 'link_bi' ? 'red' : s.kind === 'link_uni' ? 'yellow' : 'orange'}>
                        {s.kind_label}
                      </Badge>
                      <b>{s.kind.startsWith('node_') ? s.node : `${s.node} ${s.kind === 'link_bi' ? '↔' : '→'} ${s.peer}`}</b>
                      <Box sx={{ flex: 1 }} />
                      <Badge tone="indigo">置信度 {s.confidence}%</Badge>
                    </Box>
                    <Box sx={{ fontSize: 12.5, color: palette.text2, lineHeight: 1.45 }}>{s.evidence}</Box>
                  </Box>
                ))}
              </Box>
            ) : eventOpen.judgment && (
              <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 1, mb: 2 }}>
                {eventOpen.judgment.replace(/。$/, '').split('；').filter(Boolean).map((part) => (
                  <Box key={part} sx={{ px: 1.5, py: 1, borderRadius: '8px', bgcolor: '#f8fafc', border: `1px solid ${palette.border}`, fontSize: 13 }}>{part}</Box>
                ))}
              </Box>
            )}
            {(eventOpen.lines || []).length > 0 && (
              <Box sx={{ mb: 2, display: 'grid', gap: 0.75, fontFamily: mono, fontSize: 12.5, lineHeight: 1.6 }}>
                {eventOpen.lines.map((ln, i) => <Box key={i}>{ln}</Box>)}
              </Box>
            )}
            <Box sx={{ borderTop: `1px solid ${palette.border}`, pt: 1.5, display: 'grid', gap: 0.75 }}>
              {(eventOpen.members || []).map((m) => (
                <Box key={m.key} sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 2, fontSize: 13.5 }}>
                  <span>{m.name}</span>
                  {m.resolved ? <Badge tone="green">已恢复</Badge> : <Badge tone="red">未恢复</Badge>}
                </Box>
              ))}
            </Box>
          </Box>
        )}
      </SpDialog>

      <SpDialog open={!!mtr} onClose={() => setMtr(null)} title="MTR 路由追踪快照" wide
        bodySx={{ p: '0 !important', maxHeight: '70vh', overflowY: 'auto' }}>
        {mtr && <MtrTable hops={mtr.hops} targetIp={mtr.targetIp} />}
      </SpDialog>

      <SpDialog open={!!(ackRow || ackEvent)} onClose={() => { setAckRow(null); setAckEvent(null); }}
        title={ackEvent ? `确认告警事件 #${ackEvent.id}` : '确认告警'}
        actions={<>
          <Button variant="outlined" onClick={() => { setAckRow(null); setAckEvent(null); }}>取消</Button>
          <Button variant="contained" onClick={saveAck}>确认</Button>
        </>}>
        {ackEvent && (
          <Typography sx={{ ...muted, fontSize: 13, mb: 1.5 }}>
            事件: <b>{ackEvent.headline}</b>（确认后 24 小时内不再推送催办通知，恢复时仍会发恢复通知）
          </Typography>
        )}
        {ackRow && (
          <Typography sx={{ ...muted, fontSize: 13, mb: 1 }}>
            链路: <b>{ackRow.Fromname} → {ackRow.Targetname}</b>　时间: {ackRow.Logtime}
          </Typography>
        )}
        <Box sx={{ mb: 2 }}>
          <FieldLabel>处理说明 / 原因</FieldLabel>
          <TextField fullWidth multiline rows={3} autoFocus value={ackReason} onChange={(e) => setAckReason(e.target.value)}
            placeholder="如: 机房线路割接, 已联系运营商, 预计 2 小时恢复" sx={textareaSx} />
        </Box>
      </SpDialog>

      <SpDialog open={!!muteRow} onClose={() => setMuteRow(null)} title={muteRow && muteRow._manual ? '新增全网屏蔽' : '屏蔽告警'}
        actions={<>
          <Button variant="outlined" onClick={() => setMuteRow(null)}>取消</Button>
          <Button variant="contained" onClick={saveMute}>屏蔽</Button>
        </>}>
        {muteRow && muteRow._manual ? (
          <Box sx={{ mb: 2 }}>
            <FieldLabel>屏蔽目标节点（或输入 源IP|目标IP 仅屏蔽单条链路）</FieldLabel>
            <TextField select fullWidth value={muteTargetInput} onChange={(e) => setMuteTargetInput(e.target.value)}
              SelectProps={{ native: false }}>
              {allNodes.map((n) => (
                <MenuItem key={n.Addr} value={n.Addr}>{n.Name} ({n.Addr})</MenuItem>
              ))}
            </TextField>
          </Box>
        ) : muteRow && (
          <>
            <Typography sx={{ ...muted, fontSize: 13, mb: 1 }}>
              目标: <b>{muteRow.Targetname}</b> <Box component="span" sx={{ fontFamily: mono, fontSize: 12.5 }}>{muteRow.Targetip}</Box>
              （源节点 {muteRow.Fromname}）
            </Typography>
            {isAdmin && (
              <Box sx={{ mb: 1.5 }}>
                <FieldLabel>屏蔽范围</FieldLabel>
                <RadioGroup row value={muteScope} onChange={(e) => setMuteScope(e.target.value)}>
                  <FormControlLabel value="global" control={<Radio size="small" />} label="全网屏蔽该目标（推荐）" />
                  <FormControlLabel value="link" control={<Radio size="small" />} label="全网仅屏蔽此链路" />
                  <FormControlLabel value="node" control={<Radio size="small" />} label="仅源节点本地屏蔽" />
                </RadioGroup>
              </Box>
            )}
          </>
        )}
        <Box sx={{ mb: 2 }}>
          <FieldLabel>暂停通知时长</FieldLabel>
          <TextField select fullWidth value={muteMinutes} onChange={(e) => setMuteMinutes(e.target.value)}>
            {MUTE_OPTIONS.map((o) => <MenuItem key={o.v} value={o.v}>{o.label}</MenuItem>)}
          </TextField>
        </Box>
        <Box sx={{ mb: 2 }}>
          <FieldLabel>原因（必填，便于团队知晓）</FieldLabel>
          <TextField fullWidth multiline rows={3} autoFocus value={muteReason} onChange={(e) => setMuteReason(e.target.value)}
            placeholder="如: 已知故障 / 计划割接维护" sx={textareaSx} />
        </Box>
        <Typography sx={{ fontSize: 13.5, color: palette.text2 }}>
          屏蔽期间该目标的告警与恢复均不再通知（仍会记录），到期自动恢复通知。
        </Typography>
      </SpDialog>
    </>
  );
}
