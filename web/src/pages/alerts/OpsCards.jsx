import { useEffect, useState } from 'react';
import { Button } from '../../components/shadcn/button';
import { Card, Dot, Tag } from '../../components/shadcn/primitives';
import { useToast } from '../../components/Feedback';
import { CH_TYPE_NAMES } from '../config/logic';
import { getJSON, postForm } from '../../api';
import { cn } from '../../lib/utils';

function Head({ title, children }) {
  return <div className="flex min-h-[46px] items-center gap-2.5 border-b border-line px-4 py-2 text-[13px] font-semibold"><span className="flex-1">{title}</span>{children}</div>;
}

export function ClusterCard({ onRoute }) {
  const [res, setRes] = useState(null);
  const [err, setErr] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = () => {
      if (document.hidden) return;
      getJSON('/api/cluster/status.json', { timeout: 30000 })
        .then((r) => { if (alive && r && r.status === 'true') { setRes(r); setErr(false); } })
        .catch(() => alive && setErr(true));
    };
    load();
    const t = setInterval(load, 30000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  const nodes = (res && res.nodes) || [];
  const online = nodes.filter((n) => n.online || n.self).length;
  const acting = nodes.find((n) => n.endpoint === (res && res.acting));
  const standby = nodes.filter((n) => n.candidate && n !== acting).sort((a, b) => a.priority - b.priority)[0];
  // 票数只有主节点自己知道; 从备用节点打开时只显示在线数
  const quorum = !!res && res.election_mode === 'quorum' && res.acting === res.self && res.quorum_size > 0;
  const allOn = nodes.length > 0 && online === nodes.length;
  const box = (role, n, ok, desc) => (
    <div className="min-w-0 flex-1 rounded-[9px] border border-border px-3.5 py-3">
      <div className="text-xs text-muted">{role}</div>
      <div className="flex items-center gap-2"><Dot tone={ok ? 'ok' : 'bad'} /><b className="truncate font-mono text-sm font-semibold">{n.name || n.addr}</b></div>
      <div className="mt-0.5 text-[13px] text-secondary">{desc}</div>
    </div>
  );
  return (
    <Card>
      <Head title="集群容灾">
        {nodes.length > 0 && (quorum
          ? <Tag tone={res.quorum_acks >= res.quorum_size ? 'ok' : 'bad'}>{res.quorum_acks} / {nodes.length} 票确认</Tag>
          : <Tag tone={allOn ? 'ok' : 'bad'}>{online} / {nodes.length} 在线</Tag>)}
        <Button onClick={() => onRoute('/cluster.html')}>管理</Button>
      </Head>
      {!res && <p className="px-4 py-8 text-center text-[13px] text-muted">{err ? '集群状态获取失败' : '正在获取集群状态'}</p>}
      {res && (
        <div className="p-4">
          <div className="flex items-center max-[600px]:flex-col max-[600px]:items-stretch">
            {acting && box('主节点', acting, acting.online || acting.self, quorum ? `任期 ${res.term}，负责报警判定` : '负责报警判定和通知')}
            {standby && <span className={cn('h-0.5 w-10 shrink-0 max-[600px]:mx-auto max-[600px]:h-4 max-[600px]:w-0.5', standby.online || standby.self ? 'bg-primary' : 'bg-danger')} />}
            {standby && box('备用节点', standby, standby.online || standby.self, !(standby.online || standby.self) ? '离线，暂时无法接管' : standby.epoch < res.maxepoch ? '在线，配置同步中' : '配置已同步，可随时接管')}
          </div>
          <div className="mt-4 flex gap-1">
            {nodes.map((n) => <span key={n.endpoint} title={`${n.name || n.addr}：${n.online || n.self ? '在线' : '离线'}`} className={cn('h-7 flex-1 rounded', n.online || n.self ? 'bg-primary/85' : 'bg-danger')} />)}
          </div>
          <p className="mt-2 text-xs text-muted">{allOn ? `${nodes.length} 个节点全部在线${quorum ? `，至少 ${res.quorum_size} 票才能当选主节点` : ''}` : `离线：${nodes.filter((n) => !n.online && !n.self).map((n) => n.name || n.addr).join('、')}`}</p>
        </div>
      )}
    </Card>
  );
}

export function ChannelsCard({ cfg, mailReady, onRoute }) {
  const toast = useToast();
  const [busy, setBusy] = useState(-1);
  const channels = cfg.Channels || [];
  const test = (ch, i) => {
    setBusy(i);
    postForm('/api/alerttest.json', { channel: JSON.stringify(ch) })
      .then((r) => (r.status === 'true' ? toast('测试消息已发送，请到对应群确认', 'ok') : toast(`发送失败: ${r.info || ''}`, 'err')))
      .catch(() => toast('测试请求失败', 'err'))
      .finally(() => setBusy(-1));
  };
  const row = 'flex items-center gap-3 border-b border-line px-4 py-4 last:border-0';
  return (
    <Card>
      <Head title="通知渠道"><Button onClick={() => onRoute('/config.html#alert')}>添加或修改</Button></Head>
      {channels.map((ch, i) => (
        <div key={`${ch.Type}|${ch.Name}`} className={row}>
          <Dot tone={ch.Enabled ? 'ok' : 'neutral'} />
          <div className="min-w-0 flex-1 text-[13px]">
            <div className="truncate font-semibold">{ch.Name || '-'}</div>
            <div className="text-xs text-muted">{CH_TYPE_NAMES[ch.Type] || ch.Type} · {ch.Enabled ? '已启用' : '已停用'}</div>
          </div>
          <Button disabled={busy === i} onClick={() => test(ch, i)}>{busy === i ? '发送中' : '发送测试'}</Button>
        </div>
      ))}
      <div className={row}>
        <Dot tone={mailReady ? 'ok' : 'neutral'} />
        <div className="text-[13px]"><div className="font-semibold">邮件</div><div className="text-xs text-muted">{mailReady ? '已配置' : '未配置'}</div></div>
      </div>
    </Card>
  );
}
