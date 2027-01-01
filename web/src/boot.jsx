import { createContext, lazy, StrictMode, Suspense, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Box, Button, CssBaseline, ThemeProvider } from '@mui/material';
import './index.css';
import { theme } from './theme';
import { getJSON } from './api';
import Shell from './components/Shell';
import { FeedbackProvider, useConfirm } from './components/Feedback';
import { Spinner } from './components/ui';

const ROUTES = {
  index: { title: '概览', href: '/index.html', Component: lazy(() => import('./pages/Overview')) },
  pingmesh: { title: 'Pingmesh', href: '/pingmesh.html', Component: lazy(() => import('./pages/Pingmesh')) },
  reverse: { title: '反向 Ping', href: '/reverse.html', Component: lazy(() => import('./pages/Reverse')) },
  topology: { title: '网络拓扑', href: '/topology.html', Component: lazy(() => import('./pages/Topology')) },
  mapping: { title: '全球延迟', href: '/mapping.html', Component: lazy(() => import('./pages/Mapping')) },
  tools: { title: '检测工具', href: '/tools.html', Component: lazy(() => import('./pages/Tools')) },
  alerts: { title: '报警记录', href: '/alerts.html', Component: lazy(() => import('./pages/Alerts')) },
  cluster: { title: '集群容灾', href: '/cluster.html', Component: lazy(() => import('./pages/Cluster')) },
  config: { title: '系统配置', href: '/config.html', Component: lazy(() => import('./pages/Config')) },
  users: { title: '用户管理', href: '/users.html', Component: lazy(() => import('./pages/Users')) },
};

function pageIdFromPath(pathname) {
  const clean = (pathname || '/').replace(/^\/+/, '').replace(/\.html$/i, '').toLowerCase();
  if (!clean || clean === 'index') return 'index';
  return ROUTES[clean] ? clean : 'index';
}

const AppCtx = createContext({
  navigate: () => {},
  setNavGuard: () => {},
  updateConfig: () => {},
});

export function useApp() {
  return useContext(AppCtx);
}

// 页面长时间开着时自动跟上新版本: 回到前台或每 5 分钟比对一次当前页面引用的入口脚本,
// 变了就刷新(页面在后台时直接刷新; 前台时等用户下次切回来, 避免打断正在进行的操作)
function useReleaseWatch() {
  useEffect(() => {
    const mine = Array.from(document.scripts).map((s) => s.getAttribute('src') || '').find((s) => s.startsWith('/assets/app/'));
    if (!mine) return undefined;
    let stale = false;
    const check = () => fetch(window.location.pathname, { cache: 'no-store', credentials: 'same-origin' })
      .then((r) => (r.ok && !r.redirected ? r.text() : ''))
      .then((html) => { if (html && html.indexOf('src="' + mine + '"') < 0 && html.indexOf('/assets/app/') >= 0) stale = true; })
      .catch(() => {});
    const onVis = () => {
      if (document.visibilityState === 'hidden') { check(); return; }
      if (stale) { window.location.reload(); return; }
      check().then(() => { if (stale) window.location.reload(); });
    };
    const timer = setInterval(check, 5 * 60 * 1000);
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVis); };
  }, []);
}

function SpaApp({ initialId }) {
  useReleaseWatch();
  const confirm = useConfirm();
  const [ctx, setCtx] = useState(null);
  const [bootErr, setBootErr] = useState(null);
  const [pageId, setPageId] = useState(() => initialId || pageIdFromPath(window.location.pathname));
  // 同一页面只换了查询参数时(如 ⌘K 里换节点), 递增以重新挂载页面读取新参数
  const [navSeq, setNavSeq] = useState(0);
  const navGuardRef = useRef(null);

  const setNavGuard = useCallback((fn) => {
    navGuardRef.current = fn;
  }, []);

  const updateConfig = useCallback((nextCfg) => {
    if (nextCfg) {
      setCtx((prev) => (prev ? { ...prev, config: nextCfg } : prev));
      return;
    }
    getJSON('/api/config.json')
      .then((config) => setCtx((prev) => (prev ? { ...prev, config } : prev)))
      .catch(() => {});
  }, []);

  const navigate = useCallback(async (href) => {
    if (!href) return;
    const url = new URL(href, window.location.origin);
    const nextId = pageIdFromPath(url.pathname);
    if (!ROUTES[nextId]) {
      window.location.href = href;
      return;
    }
    if (nextId === pageId && url.hash === window.location.hash && url.search === window.location.search) return;
    if (navGuardRef.current) {
      const msg = navGuardRef.current();
      if (msg) {
        const ok = await confirm('未保存的修改', msg, { okText: '放弃并离开', danger: true });
        if (!ok) return;
        navGuardRef.current = null;
      }
    }
    window.history.pushState({ pageId: nextId }, '', url.pathname + url.search + url.hash);
    setPageId(nextId);
    if (url.search) setNavSeq((n) => n + 1);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [pageId, confirm]);

  useEffect(() => {
    const onPop = () => {
      setPageId(pageIdFromPath(window.location.pathname));
      if (window.location.search) setNavSeq((n) => n + 1);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // 鉴权成功后拉配置: whoami 失败/未登录 → 跳登录; 配置拉取失败 → 展示可重试错误页,
  // 不再因为 ctx 始终为 null 而无限转圈。
  const loadCtx = useCallback(() => {
    setBootErr(null);
    getJSON('/api/whoami.json')
      .then((res) => {
        if (!res || !res.user) throw new Error('no user');
        return res.user;
      })
      .then((user) =>
        getJSON('/api/config.json').then(
          (config) => setCtx({ user, config }),
          () => { setBootErr('获取节点配置失败，请检查节点状态后重试'); },
        ),
      )
      .catch(() => { window.location.href = '/login.html'; });
  }, []);

  useEffect(() => { loadCtx(); }, [loadCtx]);

  const route = ROUTES[pageId] || ROUTES.index;
  useEffect(() => {
    const brand = (ctx && ctx.config && ctx.config.Brand && ctx.config.Brand.Name) || 'ZENLENET';
    document.title = `${route.title} - ${brand} PingMesh`;
  }, [route.title, ctx]);

  if (bootErr) {
    return (
      <Box sx={{ height: '100vh', display: 'grid', placeItems: 'center', px: 2 }}>
        <Box sx={{ textAlign: 'center' }}>
          <Box sx={{ mb: 2, fontSize: 15, color: 'text.secondary' }}>{bootErr}</Box>
          <Button variant="contained" onClick={loadCtx}>重试</Button>
        </Box>
      </Box>
    );
  }
  if (!ctx) {
    return <Box sx={{ height: '100vh', display: 'grid', placeItems: 'center' }}><Spinner size={28} /></Box>;
  }
  const PageComponent = route.Component;
  return (
    <AppCtx.Provider value={{ navigate, setNavGuard, updateConfig }}>
      <Shell page={pageId} title={route.title} user={ctx.user} config={ctx.config} onRoute={navigate}>
        <Suspense fallback={<Box sx={{ py: 10, display: 'grid', placeItems: 'center' }}><Spinner size={26} /></Box>}>
          <PageComponent key={`${pageId}:${navSeq}`} user={ctx.user} config={ctx.config} isAdmin={ctx.user.role === 'admin'} />
        </Suspense>
      </Shell>
    </AppCtx.Provider>
  );
}

export function mount(node) {
  createRoot(document.getElementById('root')).render(
    <StrictMode>
      <ThemeProvider theme={theme}>
        <CssBaseline />
        <FeedbackProvider>{node}</FeedbackProvider>
      </ThemeProvider>
    </StrictMode>,
  );
}

/** SPA 主入口: 兼容所有 *.html URL 直达与客户端无刷新切换 */
export function bootSPA(initialId) {
  mount(<SpaApp initialId={initialId} />);
}

/** 兼容旧单页入口调用 */
export function bootPage(id) {
  bootSPA(id);
}
