import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Box, Button, CircularProgress, GlobalStyles, IconButton, InputAdornment, InputBase, Stack, Typography } from '@mui/material';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import VisibilityOffOutlinedIcon from '@mui/icons-material/VisibilityOffOutlined';
import { keyframes } from '@mui/system';
import { getJSON, postForm } from '../api';
import { startScene } from './loginScene';

const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const GREEN_BTN = '#00873A';
const GREEN_MARK = '#00A147';
const GREEN_LIT = '#2BC46F';
const INK = '#EDF1EE';
const INK_MUTED = '#A3ADA7';
const BORDER_DIM = 'rgba(226,240,232,.2)';
const FIELD_BG = '#050706';

const OPENING_HOLD_MS = 880;
const HUB_LABELS = [
  ['香港', ''],
  ['新加坡', ''],
  ['东京', ''],
];

const shake = keyframes`0%,100%{transform:translateX(0)}25%{transform:translateX(-6px)}75%{transform:translateX(6px)}`;

function ZenlenetMark({ width }) {
  return (
    <svg
      width={width}
      viewBox="6 8 228 110"
      fill="none"
      stroke="currentColor"
      strokeWidth="8.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ display: 'block' }}
    >
      <circle cx="24" cy="68" r="10.5" strokeWidth="7.5" />
      <circle cx="216" cy="68" r="10.5" strokeWidth="7.5" />
      <circle cx="120" cy="68" r="17" />
      <circle cx="117" cy="24" r="14" fill="currentColor" stroke="none" />
      <path d="M126 24H163.5" strokeWidth="9" />
      <path d="M84 22 61 36.5V98.5L86 113M162 47 177 56V98.5L153 113" />
    </svg>
  );
}

function MicrosoftLogo() {
  return (
    <svg width="17" height="17" viewBox="0 0 23 23" aria-hidden="true" style={{ display: 'block' }}>
      <rect x="1" y="1" width="10" height="10" fill="#f25022" />
      <rect x="12" y="1" width="10" height="10" fill="#7fba00" />
      <rect x="1" y="12" width="10" height="10" fill="#00a4ef" />
      <rect x="12" y="12" width="10" height="10" fill="#ffb900" />
    </svg>
  );
}

function DarkField({ label, id: fixedId, ...props }) {
  const autoId = useId();
  const fieldId = fixedId || autoId;
  return (
    <div>
      <Typography component="label" htmlFor={fieldId} sx={{ display: 'block', mb: 1, fontSize: '0.875rem', lineHeight: 1.45, color: INK_MUTED }}>
        {label}
      </Typography>
      <InputBase
        {...props}
        id={fieldId}
        fullWidth
        sx={{
          height: 54,
          borderRadius: '12px',
          border: `1px solid ${BORDER_DIM}`,
          bgcolor: FIELD_BG,
          color: INK,
          overflow: 'hidden',
          transition: `border-color 180ms ${EASE}, box-shadow 180ms ${EASE}`,
          '&:hover': { borderColor: 'rgba(226,240,232,.34)' },
          '&.Mui-focused': { borderColor: GREEN_LIT, boxShadow: '0 0 0 3px rgba(43,196,111,.26)' },
          '& input': {
            height: '100%',
            boxSizing: 'border-box',
            px: 2,
            py: 0,
            fontSize: '1rem',
            letterSpacing: 0,
            color: INK,
            caretColor: GREEN_LIT,
            '&::placeholder': { color: 'rgba(163,173,167,.48)', opacity: 1 },
            '&:-webkit-autofill, &:-webkit-autofill:hover, &:-webkit-autofill:focus': {
              WebkitTextFillColor: INK,
              boxShadow: `0 0 0 100px ${FIELD_BG} inset`,
              caretColor: GREEN_LIT,
              borderRadius: 0,
              transition: 'background-color 99999s',
            },
          },
        }}
      />
    </div>
  );
}

function useReducedMotion() {
  const [reduced, setReduced] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)').matches : false,
  );
  useEffect(() => {
    if (!window.matchMedia) return undefined;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (e) => setReduced(e.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);
  return reduced;
}

function useKeyboardInset() {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv || !window.matchMedia('(pointer: coarse)').matches) return undefined;
    const update = () => {
      const gap = Math.round(window.innerHeight - vv.height);
      setInset(vv.scale < 1.05 && gap > 140 ? gap : 0);
    };
    vv.addEventListener('resize', update);
    return () => vv.removeEventListener('resize', update);
  }, []);
  return inset;
}

function SceneBackdrop({ opening, leaving, layout, reducedMotion }) {
  const canvasRef = useRef(null);
  const logoRef = useRef(null);
  const labelsRef = useRef(null);
  const sceneRef = useRef(null);
  const stateRef = useRef({ opening, leaving, layout });
  stateRef.current = { opening, leaving, layout };

  useEffect(() => {
    if (!canvasRef.current || !logoRef.current || !labelsRef.current) return undefined;
    try {
      const rect = logoRef.current.getBoundingClientRect();
      sceneRef.current = startScene(
        canvasRef.current,
        () => {
          const r = logoRef.current?.getBoundingClientRect() || rect;
          return { ...stateRef.current.layout(), logo: { x: r.x, y: r.y, w: r.width, h: r.height } };
        },
        {
          phone: window.innerWidth < 720,
          still: reducedMotion,
          opening: stateRef.current.opening && !reducedMotion,
          labels: Array.from(labelsRef.current.children),
        },
      );
      canvasRef.current.dataset.on = 'true';
      if (stateRef.current.opening && !reducedMotion) {
        logoRef.current.dataset.points = 'true';
      }
    } catch {
      // 极少数 WebGL 受限环境静默降级为纯黑背景
    }
    return () => {
      sceneRef.current?.stop();
      sceneRef.current = null;
    };
  }, [reducedMotion]);

  useEffect(() => {
    if (!opening) sceneRef.current?.release();
  }, [opening]);

  useEffect(() => {
    if (leaving) sceneRef.current?.leave();
  }, [leaving]);

  return (
    <Box
      aria-hidden="true"
      sx={{
        position: 'fixed',
        inset: 0,
        height: '100lvh',
        overflow: 'hidden',
        pointerEvents: 'none',
        opacity: leaving ? 0 : 1,
        transition: 'opacity 620ms cubic-bezier(.5,0,.75,.4)',
      }}
    >
      <Box component="canvas" ref={canvasRef} sx={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} />
      <Box ref={labelsRef}>
        {HUB_LABELS.map(([city, tag]) => (
          <Box
            key={city}
            sx={{
              position: 'absolute',
              top: 0,
              left: 0,
              opacity: 0,
              willChange: 'transform',
              '&::before': {
                content: '""',
                position: 'absolute',
                left: 8,
                top: -8,
                width: 22,
                height: '1px',
                bgcolor: 'rgba(226,240,232,.4)',
                transform: 'rotate(-32deg)',
                transformOrigin: '0 0',
              },
            }}
          >
            <Box
              sx={{
                position: 'absolute',
                left: 36,
                top: -32,
                whiteSpace: 'nowrap',
                fontSize: '0.875rem',
                lineHeight: '20px',
                fontWeight: 500,
                color: INK,
              }}
            >
              {city}
              {tag && (
                <Box component="span" sx={{ ml: 1, fontSize: '0.75rem', fontWeight: 400, color: INK_MUTED }}>
                  {tag}
                </Box>
              )}
            </Box>
          </Box>
        ))}
      </Box>

      {/* 开场粒子 Logo 锚点与加载条：每次加载均先凝聚成 Logo 再螺旋爆散 */}
      <Box
        ref={logoRef}
        sx={{
          position: 'absolute',
          left: '50%',
          top: 'calc(50dvh - 34px)',
          width: { xs: 148, sm: 176 },
          translate: '-50% -50%',
          color: GREEN_MARK,
          visibility: opening ? 'visible' : 'hidden',
          opacity: opening ? 1 : 0,
          transition: 'opacity 260ms, visibility 0s 260ms',
          '& > svg': { width: '100%', height: 'auto', animation: 'pm-logo-in 260ms both' },
          '&[data-points] > svg': { opacity: 0, transition: 'opacity 420ms 180ms', animation: 'none' },
          '& > div': {
            position: 'absolute',
            left: '14%',
            right: '14%',
            top: 'calc(100% + 34px)',
            height: '2px',
            borderRadius: 1,
            bgcolor: 'rgba(226,240,232,.15)',
            overflow: 'hidden',
          },
          '& > div > div': {
            height: '100%',
            bgcolor: GREEN_LIT,
            transformOrigin: '0 50%',
            animation: 'pm-logo-fill 980ms cubic-bezier(.3,.1,.2,1) both',
          },
          '@keyframes pm-logo-in': { from: { opacity: 0 } },
          '@keyframes pm-logo-fill': { from: { transform: 'scaleX(0)' } },
        }}
      >
        <ZenlenetMark width={176} />
        <div>
          <div />
        </div>
      </Box>
    </Box>
  );
}

function HeroCopy({ brandTitle, shown }) {
  return (
    <Box
      sx={{
        minWidth: 0,
        '& p': {
          animation: shown ? `pm-rise 900ms ${EASE} both` : 'none',
          opacity: shown ? undefined : 0,
        },
        '& p:nth-of-type(2)': { animationDelay: '60ms' },
        '& p:nth-of-type(3)': { animationDelay: '140ms' },
        '@keyframes pm-rise': { from: { opacity: 0, transform: 'translateY(14px)' } },
      }}
    >
      <Typography
        sx={{
          fontSize: { xs: '0.875rem', md: '1.0625rem' },
          fontWeight: 600,
          lineHeight: 1.5,
          letterSpacing: '0.04em',
          color: GREEN_LIT,
        }}
      >
        {brandTitle}
      </Typography>
      <Typography
        sx={{
          mt: { xs: 1, md: 2.25 },
          fontSize: { xs: '2.375rem', md: 'clamp(3.5rem, 6.2vw, 7rem)' },
          fontWeight: 600,
          lineHeight: { xs: 1.24, md: 1.16 },
          letterSpacing: '-0.015em',
          color: '#DDE3DF',
        }}
      >
        互联无界
        <br />
        洞见于微
      </Typography>
      <Typography
        sx={{
          mt: { xs: 1.5, md: 3.5 },
          fontSize: { xs: '0.9375rem', md: '1.125rem' },
          lineHeight: 1.7,
          color: INK_MUTED,
        }}
      >
        每一次连接，皆有回响。
      </Typography>
    </Box>
  );
}

export default function Login() {
  const reducedMotion = useReducedMotion();
  const keyboardInset = useKeyboardInset();

  const [meta, setMeta] = useState(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [shaking, setShaking] = useState(false);
  // 每次进入登录页均展示开场 Logo 粒子爆炸动效（不使用 sessionStorage 跳过）
  const [opening, setOpening] = useState(() => !reducedMotion);

  const formRef = useRef(null);
  const wordsRef = useRef(null);
  const shakeTimer = useRef(null);

  const showErr = (msg) => {
    setErr(msg);
    setShaking(true);
    clearTimeout(shakeTimer.current);
    shakeTimer.current = setTimeout(() => setShaking(false), 450);
  };

  useLayoutEffect(() => {
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    const prevColor = themeMeta?.content ?? '';
    document.documentElement.style.background = '#000';
    if (themeMeta) themeMeta.content = '#000000';
    return () => {
      document.documentElement.style.background = '';
      if (themeMeta) themeMeta.content = prevColor;
    };
  }, []);

  // 开场动画计时释放：确保每次打开都能完整看到 Logo 凝聚与粒子爆散
  useEffect(() => {
    if (!opening) return undefined;
    if (reducedMotion) {
      setOpening(false);
      return undefined;
    }
    const timer = setTimeout(() => setOpening(false), OPENING_HOLD_MS);
    return () => clearTimeout(timer);
  }, [opening, reducedMotion]);

  // 开场结束后桌面端自动聚焦用户名输入框
  useEffect(() => {
    if (opening) return;
    if (window.matchMedia && window.matchMedia('(pointer: fine)').matches) {
      const input = formRef.current?.querySelector('input');
      input?.focus({ preventScroll: true });
    }
  }, [opening]);

  useEffect(() => {
    const oauthErr = new URLSearchParams(window.location.search).get('oauth_error');
    if (oauthErr) showErr(decodeURIComponent(oauthErr.replace(/\+/g, ' ')));
    getJSON('/api/loginmeta.json')
      .then((m) => {
        setMeta(m || {});
        if (m && m.brand) document.title = `登录 - ${m.brand.Name || 'ZENLENET'} PingMesh`;
      })
      .catch(() => {});
    return () => clearTimeout(shakeTimer.current);
  }, []);

  useEffect(() => {
    if (!keyboardInset || !formRef.current) return;
    if (formRef.current.getBoundingClientRect().height + 60 < window.innerHeight - keyboardInset) {
      window.scrollTo(0, 0);
    } else {
      document.activeElement?.scrollIntoView({ block: 'center' });
    }
  }, [keyboardInset]);

  const measureLayout = () => {
    const toBox = (r) => ({ x: r?.x ?? 0, y: r?.y ?? 0, w: r?.width ?? 0, h: r?.height ?? 0 });
    const quiet = toBox(formRef.current?.getBoundingClientRect());
    const words = toBox(wordsRef.current?.getBoundingClientRect());
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const desktopRight = quiet.x > vw / 2;
    const floorY = (words.h ? words.y : quiet.y) - (desktopRight ? 24 : 48);
    return {
      quiet,
      words,
      stage: desktopRight
        ? { x: vw * 0.05, y: vh * 0.13, w: quiet.x - vw * 0.1, h: Math.max(floorY - vh * 0.13, vh * 0.3) }
        : { x: vw * 0.07, y: 96, w: vw * 0.78, h: Math.max(floorY - 104, vh * 0.14) },
    };
  };

  const submit = (e) => {
    e.preventDefault();
    if (busy || leaving) return;
    if (!username.trim() || !password) {
      showErr('请输入用户名和密码');
      return;
    }
    setBusy(true);
    setErr('');
    postForm('/api/login.json', { username: username.trim(), password })
      .then((res) => {
        if (res.status === 'true') {
          setLeaving(true);
          setTimeout(() => {
            window.location.href = '/index.html';
          }, reducedMotion ? 0 : 520);
        } else {
          showErr(res.info || '登录失败');
          setBusy(false);
        }
      })
      .catch(() => {
        showErr('服务不可用，请稍后重试');
        setBusy(false);
      });
  };

  const brandName = (meta && meta.brand && meta.brand.Name) || 'ZENLENET';
  const brandTitle = `${brandName.toUpperCase()} PINGMESH`;

  return (
    <>
      <GlobalStyles
        styles={{
          'html, body, #root': { margin: 0, padding: 0, minHeight: '100%', background: '#000' },
        }}
      />
      <Box
        component="main"
        sx={{
          position: 'relative',
          boxSizing: 'border-box',
          minHeight: '100dvh',
          display: 'flex',
          flexDirection: 'column',
          bgcolor: '#000',
          color: INK,
          colorScheme: 'dark',
          '& ::selection': { bgcolor: 'rgba(43,196,111,.38)', color: '#fff' },
          transition: `padding-bottom 240ms ${EASE}`,
        }}
        style={{ paddingBottom: keyboardInset }}
      >
        <SceneBackdrop opening={opening} leaving={leaving} layout={measureLayout} reducedMotion={reducedMotion} />

        {leaving && (
          <Box
            role="status"
            aria-label="正在进入控制台"
            sx={{
              position: 'fixed',
              inset: 0,
              display: 'grid',
              placeItems: 'center',
              color: GREEN_MARK,
              animation: 'pm-leave-pulse 1.4s ease-in-out infinite both',
              '@keyframes pm-leave-pulse': { '0%, 100%': { opacity: 0.25 }, '50%': { opacity: 0.95 } },
            }}
          >
            <ZenlenetMark width={72} />
          </Box>
        )}

        <Box
          sx={{
            position: 'relative',
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            transition: `opacity ${leaving ? 200 : 320}ms ease-out`,
          }}
          style={{ opacity: opening || leaving ? 0 : 1, pointerEvents: opening || leaving ? 'none' : undefined }}
        >
          <Box
            component="header"
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              height: { xs: 64, md: 76 },
              px: { xs: 2.5, sm: 5, md: '4vw' },
            }}
          >
            <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', color: GREEN_MARK }}>
              <ZenlenetMark width={54} />
              <Box
                component="span"
                sx={{
                  fontSize: 'clamp(0.875rem, 4.4vw, 1.25rem)',
                  fontWeight: 650,
                  letterSpacing: '-0.005em',
                  whiteSpace: 'nowrap',
                  color: '#fff',
                }}
              >
                {brandTitle}
              </Box>
            </Stack>
          </Box>

          <Box
            sx={{
              flex: 1,
              display: 'grid',
              alignItems: 'end',
              alignContent: 'end',
              gridTemplateColumns: { xs: 'minmax(0, 440px)', md: 'minmax(0, 1fr) 400px' },
              justifyContent: { xs: 'center', md: 'stretch' },
              columnGap: 8,
              rowGap: 3.5,
              px: { xs: 2.5, sm: 5 },
              pl: { md: '4vw' },
              pr: { md: '7vw' },
              pt: { xs: 2, md: 4 },
              pb: { xs: 'max(20px, env(safe-area-inset-bottom))', md: 'clamp(40px, 9vh, 104px)' },
            }}
          >
            <Box
              ref={wordsRef}
              sx={{
                display: { xs: !keyboardInset ? 'block' : 'none', md: 'block' },
                '@media (max-width: 899px) and (max-height: 480px)': { display: 'none' },
              }}
            >
              <HeroCopy brandTitle={brandTitle} shown={!opening} />
            </Box>

            <Box component="form" ref={formRef} onSubmit={submit} autoComplete="on" noValidate sx={{ minWidth: 0 }}>
              <Stack
                spacing={2.25}
                sx={{
                  animation: shaking ? `${shake} .4s` : !opening ? `pm-form-step 360ms ${EASE} both` : 'none',
                  '@keyframes pm-form-step': { from: { opacity: 0, transform: 'translateY(8px)' } },
                }}
              >
                <Box sx={{ position: { xs: 'absolute', md: 'static' }, clipPath: { xs: 'inset(50%)', md: 'none' } }}>
                  <Typography
                    component="h1"
                    sx={{
                      mb: { md: 0.5 },
                      fontSize: { xs: '1.5rem', md: '1.75rem' },
                      fontWeight: 600,
                      lineHeight: 1.35,
                      letterSpacing: '-0.01em',
                      color: INK,
                    }}
                  >
                    登录
                  </Typography>
                </Box>

                {err && (
                  <Box
                    role="alert"
                    sx={{
                      px: 2,
                      py: 1.5,
                      borderRadius: '12px',
                      border: '1px solid rgba(255,138,122,.42)',
                      bgcolor: '#0D0605',
                      color: '#FFB6AB',
                      fontSize: '0.875rem',
                      lineHeight: 1.6,
                      overflowWrap: 'anywhere',
                    }}
                  >
                    {err}
                  </Box>
                )}

                <DarkField
                  id="username"
                  label="用户名"
                  name="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoComplete="username"
                  inputProps={{ autoCapitalize: 'none', spellCheck: false, enterKeyHint: 'next' }}
                />

                <DarkField
                  id="password"
                  label="密码"
                  name="password"
                  type={showPwd ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                  inputProps={{ autoCapitalize: 'none', spellCheck: false, enterKeyHint: 'go' }}
                  endAdornment={
                    <InputAdornment position="end" sx={{ mr: 0.75 }}>
                      <IconButton
                        aria-label={showPwd ? '隐藏密码' : '显示密码'}
                        onClick={() => setShowPwd((v) => !v)}
                        sx={{
                          width: 44,
                          height: 44,
                          color: INK_MUTED,
                          '&:hover': { color: INK, bgcolor: 'transparent' },
                          '&.Mui-focusVisible': { outline: `2px solid ${GREEN_LIT}`, outlineOffset: -4 },
                        }}
                      >
                        {showPwd ? <VisibilityOffOutlinedIcon fontSize="small" /> : <VisibilityOutlinedIcon fontSize="small" />}
                      </IconButton>
                    </InputAdornment>
                  }
                />

                <Stack spacing={1.5} sx={{ pt: 0.5 }}>
                  <Button
                    id="login-btn"
                    type="submit"
                    variant="contained"
                    fullWidth
                    disabled={busy}
                    sx={{
                      height: 54,
                      borderRadius: '27px',
                      fontSize: '1rem',
                      fontWeight: 600,
                      letterSpacing: '0.02em',
                      color: '#fff',
                      background: GREEN_BTN,
                      boxShadow: 'inset 0 0 0 1px rgba(255,255,255,.14)',
                      transition: `box-shadow 180ms ${EASE}, transform 140ms ${EASE}`,
                      '&:hover': {
                        background: GREEN_BTN,
                        boxShadow: 'inset 0 0 0 1px rgba(255,255,255,.55)',
                      },
                      '&.Mui-disabled': {
                        background: GREEN_BTN,
                        color: 'rgba(255,255,255,.8)',
                        opacity: 0.85,
                      },
                      '&.Mui-focusVisible': { outline: `2px solid ${GREEN_LIT}`, outlineOffset: 3 },
                    }}
                  >
                    {busy ? <CircularProgress size={20} sx={{ color: '#fff' }} /> : '登录'}
                  </Button>

                  {meta && meta.microsoft_oauth && (
                    <Button
                      component="a"
                      href="/api/oauth/microsoft/login"
                      variant="outlined"
                      fullWidth
                      startIcon={<MicrosoftLogo />}
                      sx={{
                        height: 54,
                        borderRadius: '27px',
                        fontSize: '0.9375rem',
                        fontWeight: 500,
                        letterSpacing: '0.01em',
                        color: INK,
                        bgcolor: 'rgba(5,7,6,.6)',
                        borderColor: 'rgba(226,240,232,.24)',
                        '&:hover': {
                          color: '#fff',
                          borderColor: 'rgba(226,240,232,.6)',
                          bgcolor: 'rgba(5,7,6,.75)',
                        },
                        '&.Mui-focusVisible': { outline: `2px solid ${GREEN_LIT}`, outlineOffset: 3 },
                      }}
                    >
                      使用 Microsoft 365 登录
                    </Button>
                  )}
                </Stack>

                {meta && meta.defaultcreds && (
                  <Typography sx={{ fontSize: '0.8125rem', color: INK_MUTED, textAlign: 'center' }}>
                    首次部署默认账号 <Box component="b" sx={{ color: INK }}>admin / admin123</Box>，登录后请尽快修改密码
                  </Typography>
                )}
              </Stack>
            </Box>
          </Box>
        </Box>
      </Box>
    </>
  );
}
