import { useEffect, useMemo, useRef, useState } from 'react';
import { BellOff, LineChart, Terminal } from 'lucide-react';
import { NAV_ICONS } from './icons';
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from './shadcn/command';
import { Dot, Kbd, Tag } from './shadcn/primitives';
import { getJSON, nodeName, sourceNodes } from '../api';
import { cityOf } from '../lib/utils';

const enc = encodeURIComponent;
const MAX_LINKS = 4;

export default function CommandPalette({ open, onOpenChange, config, pages, isAdmin, onRoute }) {
  const [q, setQ] = useState('');
  const [topo, setTopo] = useState(null);

  // 打开时取一次主节点缓存的链路状态, 用来在结果里显示延迟和异常
  useEffect(() => {
    if (!open) return undefined;
    setQ('');
    const ctrl = new AbortController();
    getJSON('/api/mesh/topology.json', { timeout: 10000, signal: ctrl.signal }).then(setTopo).catch(() => {});
    return () => ctrl.abort();
  }, [open]);

  const nodes = useMemo(() => sourceNodes(config), [config]);
  const kw = q.trim().toLowerCase();
  const matched = useMemo(() => (kw
    ? nodes.filter((n) => `${n.Name} ${n.Addr} ${cityOf(n.Name)}`.toLowerCase().includes(kw))
    : nodes), [nodes, kw]);
  const shownPages = pages.filter((p) => !kw || `${p.title} ${p.id}`.toLowerCase().includes(kw));
  const focus = kw ? matched[0] : null;
  const failed = new Set((topo && topo.failed) || []);

  const links = useMemo(() => {
    if (!focus) return [];
    const st = (topo && topo.links && topo.links[focus.Addr]) || {};
    const mt = (topo && topo.metrics && topo.metrics[focus.Addr]) || {};
    return (focus.Ping || []).map((t) => ({ t, name: nodeName(config, t), bad: st[t] === 'false', m: mt[t] }))
      .sort((a, b) => (b.bad - a.bad) || a.name.localeCompare(b.name)).slice(0, MAX_LINKS);
  }, [focus, topo, config]);

  // ⌘/Ctrl + 回车(或点击)在新标签页打开; cmdk 的 onSelect 不带事件, 在捕获阶段记下修饰键
  const newTab = useRef(false);
  const track = (e) => { newTab.current = e.metaKey || e.ctrlKey; };
  const go = (href) => {
    onOpenChange(false);
    if (newTab.current) window.open(href, '_blank', 'noopener');
    else onRoute(href);
  };
  const mac = /Mac|iPhone|iPad/.test(navigator.platform || '');

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange} title="搜索或跳转">
      <div onKeyDownCapture={track} onClickCapture={track}>
      <CommandInput value={q} onValueChange={setQ} placeholder="输入节点名、城市、IP 或页面" />
      <CommandList>
        <CommandEmpty>没有匹配的节点或页面</CommandEmpty>
        {!kw && <PageGroup pages={shownPages} go={go} />}
        {matched.length > 0 && (
          <CommandGroup heading="节点">
            {matched.slice(0, kw ? 8 : 18).map((n) => (
              <CommandItem key={n.Addr} value={`node:${n.Addr}`} onSelect={() => go(`/index.html?agent=${enc(n.Addr)}`)}>
                <Dot tone={failed.has(n.Addr) ? 'bad' : 'ok'} />
                <span className="font-mono font-semibold">{n.Name}</span>
                <span className="truncate text-xs text-muted">{[cityOf(n.Name), failed.has(n.Addr) ? '无法访问' : topo ? '在线' : '', n.Addr].filter(Boolean).join(' · ')}</span>
                <Kbd className="ml-auto hidden group-data-[selected=true]:block max-[600px]:hidden!">↵</Kbd>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {links.length > 0 && (
          <CommandGroup heading="链路">
            {links.map((l) => (
              <CommandItem key={l.t} value={`link:${focus.Addr}|${l.t}`} onSelect={() => go(`/index.html?agent=${enc(focus.Addr)}&target=${enc(l.t)}`)}>
                <Dot tone={l.bad ? 'bad' : 'ok'} />
                <span className="min-w-0 flex-1 truncate font-mono">{focus.Name} → {l.name}</span>
                {l.bad
                  ? <Tag tone="bad">{l.m && l.m.l > 0 ? `丢包 ${l.m.l.toFixed(1)}%` : '异常'}</Tag>
                  : l.m && l.m.d > 0 && <span className="font-mono text-xs text-muted">{l.m.d < 10 ? l.m.d.toFixed(1) : Math.round(l.m.d)} ms</span>}
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {focus && (
          <CommandGroup heading="操作">
            <CommandItem value="op:tools" onSelect={() => go(`/tools.html?type=mtr&from=${enc(focus.Addr)}`)}><Terminal />从 {focus.Name} 运行 MTR</CommandItem>
            {isAdmin && <CommandItem value="op:mute" onSelect={() => go(`/alerts.html?mute=${enc(focus.Addr)}`)}><BellOff />屏蔽 {focus.Name} 的报警</CommandItem>}
            <CommandItem value="op:cards" onSelect={() => go(`/index.html?agent=${enc(focus.Addr)}&view=cards`)}><LineChart />查看 {focus.Name} 的全部曲线</CommandItem>
          </CommandGroup>
        )}
        {kw && <PageGroup pages={shownPages} go={go} />}
      </CommandList>
      <div className="flex gap-4 border-t border-line px-4 py-2.5 text-xs text-muted max-[600px]:hidden"><span>↑↓ 选择</span><span>↵ 打开</span><span>{mac ? '⌘↵' : 'Ctrl ↵'} 新标签页打开</span></div>
      </div>
    </CommandDialog>
  );
}

function PageGroup({ pages, go }) {
  if (!pages.length) return null;
  return (
    <CommandGroup heading="页面">
      {pages.map((p) => <CommandItem key={p.id} value={`page:${p.id}`} onSelect={() => go(p.href)}>{NAV_ICONS[p.icon]}{p.title}</CommandItem>)}
    </CommandGroup>
  );
}
