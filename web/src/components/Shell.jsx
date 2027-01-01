import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Button, Dialog, DialogActions, DialogContent, DialogTitle, Drawer, IconButton, Stack, TextField, Box, Tooltip, useMediaQuery,
} from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import { ChevronsUpDown, KeyRound, LogOut, Menu as MenuIcon, PanelLeftClose, PanelLeftOpen, Search } from 'lucide-react';
import { NAV_ICONS } from './icons';
import { useToast } from './Feedback';
import AlarmButton from './AlarmButton';
import CommandPalette from './CommandPalette';
import ZenlenetMark from './ZenlenetMark';
import { Button as UiButton } from './shadcn/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from './shadcn/dropdown-menu';
import { Dot, Kbd, Tag } from './shadcn/primitives';
import { cn } from '../lib/utils';
import { getJSON, loadPref, postForm, savePref, sourceNodes } from '../api';
import { palette } from '../theme';

export const NAV = [
  { group: '监控' },
  { id: 'index', href: '/index.html', title: '概览', icon: 'dashboard', tab: '概览' },
  { id: 'pingmesh', href: '/pingmesh.html', title: 'Pingmesh', icon: 'mesh', tab: '矩阵' },
  { id: 'reverse', href: '/reverse.html', title: '反向 Ping', icon: 'reverse' },
  { id: 'topology', href: '/topology.html', title: '网络拓扑', icon: 'topo', tab: '拓扑' },
  { id: 'mapping', href: '/mapping.html', title: '全球延迟', icon: 'map' },
  { group: '运维' },
  { id: 'tools', href: '/tools.html', title: '检测工具', icon: 'tools' },
  { id: 'alerts', href: '/alerts.html', title: '报警记录', icon: 'alert', tab: '报警' },
  { group: '管理', admin: true },
  { id: 'cluster', href: '/cluster.html', title: '集群容灾', icon: 'cluster', admin: true },
  { id: 'config', href: '/config.html', title: '系统配置', icon: 'config', admin: true },
  { id: 'users', href: '/users.html', title: '用户管理', icon: 'users', admin: true },
];

const SlotCtx = createContext(null);
/** 把页面级控件(时间范围等)放进顶栏右侧; 窄屏顶栏放不下, 原地渲染 */
export function Topbar({ children }) {
  const el = useContext(SlotCtx);
  const wide = useMediaQuery('(min-width:1180px)');
  if (!wide) return <div className="mb-3 flex flex-wrap items-center gap-2">{children}</div>;
  return el ? createPortal(children, el) : null;
}

function PasswordDialog({ open, onClose }) {
  const toast = useToast();
  const [f, setF] = useState({ old: '', pw: '', pw2: '' });
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const save = () => {
    if (f.pw.length < 6) { toast('新密码至少6个字符', 'err'); return; }
    if (f.pw !== f.pw2) { toast('两次输入的新密码不一致', 'err'); return; }
    setBusy(true);
    postForm('/api/user/passwd.json', { oldpassword: f.old, password: f.pw })
      .then((res) => {
        if (res.status === 'true') {
          toast('密码修改成功', 'ok');
          setF({ old: '', pw: '', pw2: '' });
          onClose();
        } else toast(res.info || '修改失败', 'err');
      })
      .catch(() => toast('修改失败', 'err'))
      .finally(() => setBusy(false));
  };
  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm" PaperProps={{ sx: { maxWidth: 580 } }}>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', borderBottom: `1px solid ${palette.border}` }}>
        <Box component="span" sx={{ flex: 1 }}>修改密码</Box>
        <IconButton size="small" onClick={onClose}><CloseIcon fontSize="small" /></IconButton>
      </DialogTitle>
      <DialogContent>
        <Stack gap={2} sx={{ pt: 2.5 }}>
          <TextField label="原密码" type="password" autoComplete="current-password" value={f.old} onChange={set('old')} autoFocus />
          <TextField label="新密码" type="password" autoComplete="new-password" value={f.pw} onChange={set('pw')} helperText="至少 6 个字符" />
          <TextField label="确认新密码" type="password" autoComplete="new-password" value={f.pw2} onChange={set('pw2')}
            onKeyDown={(e) => e.key === 'Enter' && save()} />
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 2.5, py: 1.75, borderTop: `1px solid ${palette.border}` }}>
        <Button variant="outlined" onClick={onClose}>取消</Button>
        <Button variant="contained" onClick={save} disabled={busy}>保存</Button>
      </DialogActions>
    </Dialog>
  );
}

function UserMenu({ user, cfg, collapsed, onPassword }) {
  const logout = () => {
    fetch('/api/logout.json', { credentials: 'same-origin' }).finally(() => { window.location.href = '/login.html'; });
  };
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={`账户：${user.username}`}
          className={cn('flex w-full items-center gap-2.5 rounded-md p-2 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-primary/40', collapsed && 'justify-center')}>
          <span className="grid size-[26px] shrink-0 place-items-center rounded-full bg-primary text-xs font-semibold text-white">{(user.username || '?').substring(0, 1).toUpperCase()}</span>
          {!collapsed && (
            <>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] leading-tight">{user.username}</span>
                <span className="block text-[11.5px] leading-tight text-muted">{user.role === 'admin' ? '管理员' : '只读用户'}</span>
              </span>
              <ChevronsUpDown className="size-3.5 text-muted" />
            </>
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start">
        <DropdownMenuLabel>
          当前节点 {cfg.Name}（{cfg.Addr}）
          {cfg.Mode && cfg.Mode.Type === 'cloud' && <span className="block">配置最后同步 {cfg.Mode.LastSuccTime || '-'}</span>}
          <span className="block">ZENLENET PingMesh · Apache-2.0</span>
        </DropdownMenuLabel>
        <DropdownMenuItem onSelect={onPassword}><KeyRound />修改密码</DropdownMenuItem>
        <DropdownMenuItem onSelect={logout} className="text-danger"><LogOut />退出登录</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Sidebar({ page, items, cfg, user, badCount, collapsed = false, onLink, onToggle, onSearch, onPassword }) {
  const brand = cfg.Brand || {};
  const name = brand.Name || 'ZENLENET';
  const mac = /Mac|iPhone|iPad/.test(navigator.platform || '');
  return (
    <div className="flex h-full flex-col bg-sidebar px-2.5 pb-2 pt-3.5 text-foreground">
      <div className={cn('flex items-center gap-2 px-1.5 pb-3.5', collapsed && 'justify-center px-0')}>
        {brand.Logo
          ? <img src={brand.Logo} alt="" className="size-7 shrink-0 rounded-md" />
          : <span className="shrink-0 text-primary"><ZenlenetMark width={collapsed ? 32 : 30} /></span>}
        {!collapsed && <span className="min-w-0 text-sm leading-tight"><span className="block truncate font-semibold">{name}</span><span className="block text-secondary">PingMesh</span></span>}
      </div>
      <button type="button" onClick={onSearch} aria-label="搜索或跳转"
        className={cn('mb-1 flex h-8 items-center gap-2 rounded-[7px] border border-border bg-card px-2 text-[13px] text-muted shadow-card outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-primary/40', collapsed && 'justify-center')}>
        <Search className="size-3.5" />
        {!collapsed && <><span className="flex-1 text-left">搜索或跳转</span><Kbd>{mac ? '⌘K' : 'Ctrl K'}</Kbd></>}
      </button>
      <nav className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        {items.map((n) => (n.group ? (
          collapsed
            ? <div key={n.group} className="mx-2 my-2.5 h-px bg-border" />
            : <div key={n.group} className="px-2 pb-1 pt-3 text-[11px] text-muted">{n.group}</div>
        ) : (
          <Tooltip key={n.id} title={collapsed ? n.title : ''} placement="right" arrow disableInteractive>
            <a href={n.href} onClick={(e) => onLink(e, n.href)} aria-label={n.title} aria-current={n.id === page ? 'page' : undefined}
              className={cn(
                'my-px flex h-[31px] items-center gap-2.5 rounded-md px-2 text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 max-[900px]:h-10 [&_svg]:size-4 [&_svg]:shrink-0',
                collapsed && 'justify-center',
                n.id === page ? 'bg-accent font-medium text-foreground! [&_svg]:text-primary' : 'text-secondary! hover:bg-accent/70 hover:text-foreground!',
              )}>
              {NAV_ICONS[n.icon]}
              {!collapsed && <span className="flex-1 truncate">{n.title}</span>}
              {!collapsed && n.id === 'alerts' && badCount > 0 && <Tag tone="bad">{badCount}</Tag>}
            </a>
          </Tooltip>
        )))}
      </nav>
      <div className="border-t border-border pt-2">
        <UserMenu user={user} cfg={cfg} collapsed={collapsed} onPassword={onPassword} />
        <div className={cn('flex items-center px-2 text-[11px] text-muted', collapsed ? 'justify-center' : 'justify-between')}>
          {!collapsed && <span>v{cfg.Ver}</span>}
          {onToggle && (
            <UiButton variant="ghost" size="icon" className="size-7" onClick={onToggle} aria-label={collapsed ? '展开侧栏' : '收起侧栏'} title={collapsed ? '展开侧栏' : '收起侧栏'}>
              {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
            </UiButton>
          )}
        </div>
      </div>
    </div>
  );
}

export default function Shell({ page, title, user, config, onRoute, children }) {
  const compact = useMediaQuery('(max-width:900px)');
  const [navOpen, setNavOpen] = useState(false);
  const [pwOpen, setPwOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [slot, setSlot] = useState(null);
  const [collapsed, setCollapsed] = useState(() => loadPref('sp-nav-collapsed', false) === true);
  const [health, setHealth] = useState(null);
  const isAdmin = user.role === 'admin';
  // 矩阵和拓扑在宽屏上占满一屏, 不随页面滚动
  const bleed = !compact && (page === 'pingmesh' || page === 'topology');
  const rail = !compact && collapsed;
  const toggleRail = () => setCollapsed((c) => { savePref('sp-nav-collapsed', !c); return !c; });
  const hideMapping = config.Base && config.Base.Chinamap === 0;
  const items = NAV.filter((n) => (isAdmin || !n.admin) && !(hideMapping && n.id === 'mapping'));

  // 全局健康状态: 每 30 秒轻量拉取全网诊断快照（页面切后台时暂停）
  useEffect(() => {
    let alive = true;
    const poll = () => {
      if (document.hidden) return;
      getJSON('/api/matrix/diagnose.json', { timeout: 8000 })
        .then((res) => { if (alive && res && res.diagnosis) setHealth(res.diagnosis); })
        .catch(() => {});
    };
    poll();
    const t = setInterval(poll, 30000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const healthBad = !!health && (health.bad_cells > 0 || (health.unreachable_probes || []).length > 0);
  const total = useMemo(() => sourceNodes(config).length, [config]);
  const online = health ? Math.max(0, total - (health.unreachable_probes || []).length) : total;
  const healthCount = health ? ((health.suspects || []).length || health.bad_cells || (health.unreachable_probes || []).length) : 0;
  const healthTip = healthBad
    ? `${health.headline || '检测到网络异常'}（异常链路 ${health.bad_cells}/${health.total_cells}）· 点击进入矩阵定位`
    : health ? `全网正常（${health.total_cells} 条监测链路）· 点击查看 Pingmesh 矩阵` : '';
  const onLink = (e, href) => {
    setNavOpen(false);
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    onRoute(href);
  };

  const sidebar = (
    <Sidebar page={page} items={items} cfg={config} user={user} badCount={healthBad ? healthCount : 0} collapsed={rail} onLink={onLink}
      onToggle={compact ? null : toggleRail} onSearch={() => { setNavOpen(false); setCmdOpen(true); }} onPassword={() => { setNavOpen(false); setPwOpen(true); }} />
  );

  return (
    <SlotCtx.Provider value={slot}>
      <div className="flex min-h-dvh bg-background text-foreground">
        {compact ? (
          <Drawer open={navOpen} onClose={() => setNavOpen(false)}
            PaperProps={{ sx: { width: 256, borderRadius: 0, pt: 'env(safe-area-inset-top)', pb: 'env(safe-area-inset-bottom)', pl: 'env(safe-area-inset-left)' } }}>
            {sidebar}
          </Drawer>
        ) : (
          <aside className={cn('sticky top-0 h-dvh shrink-0 border-r border-border transition-[width] duration-200', rail ? 'w-16' : 'w-[216px]')}>{sidebar}</aside>
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-[1100] border-b border-border bg-card pt-[env(safe-area-inset-top)]">
            <div className="flex min-h-[50px] items-center gap-3 pl-[max(20px,env(safe-area-inset-left))] pr-[max(20px,env(safe-area-inset-right))] max-[900px]:gap-1.5 max-[900px]:px-3">
              {compact && <span className="mr-1 shrink-0 text-primary"><ZenlenetMark width={32} /></span>}
              <h1 className="truncate text-sm font-semibold max-[900px]:text-base">{!compact && <span className="font-normal text-muted">全球骨干 / </span>}{compact && page === 'index' ? 'PingMesh' : title}</h1>
              {health && !(compact && page === 'index') && (
                <button type="button" title={healthTip} aria-label="全网健康状态" onClick={() => onRoute('/pingmesh.html')}
                  className="rounded-[5px] outline-none focus-visible:ring-2 focus-visible:ring-primary/40">
                  <Tag tone={online < total ? 'bad' : 'ok'} className="py-1"><Dot tone={online < total ? 'bad' : 'ok'} />{online} / {total} 在线</Tag>
                </button>
              )}
              <div ref={setSlot} className="ml-auto flex min-w-0 items-center justify-end gap-2" />
              <AlarmButton config={config} />
              {compact && <UiButton variant="ghost" size="icon" className="size-9" onClick={() => setCmdOpen(true)} aria-label="搜索或跳转"><Search /></UiButton>}
              {compact && <UiButton variant="ghost" size="icon" className="size-9" onClick={() => setNavOpen(true)} aria-label="菜单"><MenuIcon /></UiButton>}
            </div>
          </header>
          <main className={cn('min-w-0 flex-1 bg-background', bleed ? 'h-[calc(100dvh-51px)] flex-none'
            : 'pb-5 pl-[max(20px,env(safe-area-inset-left))] pr-[max(20px,env(safe-area-inset-right))] pt-[18px] max-[900px]:px-3 max-[900px]:pb-[calc(76px+env(safe-area-inset-bottom))] max-[900px]:pt-3.5')}>
            {children}
          </main>
        </div>
        {compact && (
          <nav aria-label="主导航" className="fixed inset-x-0 bottom-0 z-[1100] grid grid-cols-4 border-t border-border bg-card pb-[env(safe-area-inset-bottom)]">
            {items.filter((n) => n.tab).map((n) => (
              <a key={n.id} href={n.href} onClick={(e) => onLink(e, n.href)} aria-current={n.id === page ? 'page' : undefined}
                className={cn('relative flex h-[58px] flex-col items-center justify-center gap-1 text-[11px] [&_svg]:size-5', n.id === page ? 'text-primary!' : 'text-muted!')}>
                {NAV_ICONS[n.icon]}{n.tab}
                {n.id === 'alerts' && healthBad && <Dot tone="bad" className="absolute left-[calc(50%+9px)] top-2" />}
              </a>
            ))}
          </nav>
        )}
      </div>
      <CommandPalette open={cmdOpen} onOpenChange={setCmdOpen} config={config} isAdmin={isAdmin} pages={items.filter((n) => n.id)} onRoute={onRoute} />
      <PasswordDialog open={pwOpen} onClose={() => setPwOpen(false)} />
    </SlotCtx.Provider>
  );
}
