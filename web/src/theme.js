import { createTheme } from '@mui/material/styles';

// 浅色 + 翡翠绿设计变量, 与 src/index.css 的 @theme 保持一致(MUI 页面和 Tailwind 页面共用一套颜色)
export const palette = {
  bg: '#f7f8f9',
  card: '#ffffff',
  border: '#e6e8eb',
  text: '#14181f',
  text2: '#566070',
  text3: '#7d8795',
  primary: '#00873a',
  primary2: '#1f9d55',
  primarySoft: '#e7f5ec',
  green: '#00873a',
  greenSoft: '#e7f5ec',
  yellow: '#e0902a',
  yellowSoft: '#fef4e0',
  red: '#d1293d',
  redSoft: '#fdecee',
};

export const shadow = '0 1px 2px rgba(20, 24, 31, .04)';
export const shadowLg = '0 10px 30px rgba(20, 24, 31, .14)';
export const font = '"Inter Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "微软雅黑", Arial, sans-serif';
export const mono = '"JetBrains Mono Variable", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

export const theme = createTheme({
  palette: {
    primary: { main: palette.primary, light: palette.primary2, dark: '#00702f' },
    success: { main: palette.green, contrastText: '#fff' },
    warning: { main: palette.yellow },
    error: { main: palette.red },
    background: { default: palette.bg, paper: palette.card },
    text: { primary: palette.text, secondary: palette.text2, disabled: palette.text3 },
    divider: palette.border,
  },
  shape: { borderRadius: 8 },
  typography: {
    fontFamily: font,
    fontSize: 13,
    button: { textTransform: 'none', fontWeight: 500 },
  },
  shadows: ['none', shadow, shadow, shadow, shadow, ...Array(20).fill(shadowLg)],
  components: {
    MuiCssBaseline: {
      styleOverrides: {
        html: { WebkitTextSizeAdjust: '100%', textSizeAdjust: '100%' },
        body: { WebkitFontSmoothing: 'antialiased', MozOsxFontSmoothing: 'grayscale', fontSize: 14, textRendering: 'optimizeLegibility', WebkitTapHighlightColor: 'transparent' },
        // 手机端: 表单输入放大到 16px, 规避 iOS Safari 聚焦输入框时整页自动缩放的跳动
        '@media (max-width:600px)': {
          '.MuiOutlinedInput-input, .MuiInputBase-input, input, textarea, select': { fontSize: '16px' },
        },
        '*': { scrollbarWidth: 'thin', scrollbarColor: '#cbd5e1 transparent' },
        '*::-webkit-scrollbar': { width: 8, height: 8 },
        '*::-webkit-scrollbar-thumb': { background: '#cbd5e1', borderRadius: 999, border: '2px solid transparent', backgroundClip: 'padding-box' },
        '*::-webkit-scrollbar-thumb:hover': { background: '#94a3b8', backgroundClip: 'padding-box' },
        // 键盘焦点环只给非 MUI 按钮; MUI 按钮由 .Mui-focusVisible 判断(触屏/点击打开弹窗时不出现方框)
        ':focus-visible:not(.MuiButtonBase-root)': { outline: `2px solid ${palette.primary2}`, outlineOffset: 2 },
        '.MuiButtonBase-root:focus-visible': { outline: 'none' },
        '.MuiButtonBase-root.Mui-focusVisible': { outline: `2px solid ${palette.primary2}`, outlineOffset: 2 },
        '::selection': { background: 'rgba(0,135,58,.18)' },
        a: { color: palette.primary, textDecoration: 'none' },
      },
    },
    MuiPaper: { styleOverrides: { rounded: { borderRadius: 10 } } },
    MuiCard: {
      defaultProps: { elevation: 0 },
      styleOverrides: { root: { border: `1px solid ${palette.border}`, boxShadow: shadow } },
    },
    MuiButton: {
      defaultProps: { disableElevation: true },
      styleOverrides: {
        root: { borderRadius: 8, fontSize: 13.5, padding: '6px 16px' },
        sizeSmall: { fontSize: 12.5, padding: '3px 10px', borderRadius: 7 },
        outlined: { borderColor: palette.border, color: palette.text2, background: '#fff', '&:hover': { background: palette.bg, borderColor: palette.border, color: palette.text } },
        containedPrimary: { background: palette.primary, '&:hover': { background: '#00702f' } },
      },
    },
    MuiChip: { styleOverrides: { root: { fontWeight: 600 } } },
    MuiToggleButton: {
      styleOverrides: {
        root: {
          border: 'none', borderRadius: '5px !important', padding: '4px 12px', lineHeight: 1.5,
          fontWeight: 500, fontSize: 12.5, color: palette.text2, textTransform: 'none', whiteSpace: 'nowrap',
          '@media (max-width:600px)': { padding: '5px 10px', fontSize: 12 },
          '&.Mui-selected': { background: '#fff', color: palette.text, boxShadow: '0 1px 2px rgba(0,0,0,.1)' },
          '&.Mui-selected:hover': { background: '#fff' },
        },
      },
    },
    MuiToggleButtonGroup: {
      styleOverrides: { root: { background: palette.bg, border: `1px solid ${palette.border}`, borderRadius: 8, padding: 2, gap: 2, flexWrap: 'wrap' } },
    },
    MuiDialog: {
      styleOverrides: {
        container: { alignItems: 'flex-start' },
        paper: {
          borderRadius: 14, marginTop: '6vh',
          '@media (max-width:600px)': {
            '&:not(.MuiDialog-paperFullScreen)': {
              margin: '3vh 10px 10px', width: 'calc(100% - 20px)', maxWidth: 'calc(100% - 20px) !important', borderRadius: 12,
            },
            '&.MuiDialog-paperFullScreen': {
              margin: 0, width: '100%', maxWidth: '100% !important', borderRadius: 0,
              paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)',
            },
          },
        },
      },
    },
    MuiBackdrop: {
      styleOverrides: {
        root: { '&:not(.MuiBackdrop-invisible)': { backgroundColor: 'rgba(20, 24, 31, .3)' } },
      },
    },
    MuiDialogTitle: { styleOverrides: { root: { fontSize: 15, fontWeight: 700, '@media (max-width:600px)': { padding: '12px 14px' } } } },
    MuiDialogContent: { styleOverrides: { root: { '@media (max-width:600px)': { padding: '14px' } } } },
    MuiDialogActions: { styleOverrides: { root: { '@media (max-width:600px)': { padding: '10px 14px' } } } },
    MuiOutlinedInput: {
      styleOverrides: {
        root: { background: '#fff', fontSize: 13.5, '& fieldset': { borderColor: palette.border } },
        input: { padding: '9px 12px' },
        inputSizeSmall: { padding: '6px 10px' },
      },
    },
    MuiInputLabel: { styleOverrides: { root: { fontSize: 13.5 } } },
    MuiTableCell: {
      styleOverrides: {
        root: { borderBottom: '1px solid #f0f1f3', padding: '11px 16px', fontSize: 13.5 },
        head: { color: palette.text3, fontSize: 12, fontWeight: 500, borderBottom: `1px solid ${palette.border}`, whiteSpace: 'nowrap' },
      },
    },
    MuiTableRow: { styleOverrides: { root: { '&.MuiTableRow-hover:hover': { background: '#fafbfb' } } } },
    MuiTab: { styleOverrides: { root: { textTransform: 'none', fontWeight: 600, fontSize: 13.5, minHeight: 46 } } },
    MuiIconButton: {
      styleOverrides: {
        root: { WebkitTapHighlightColor: 'transparent', '&:hover': { background: '#f0f1f3' } },
      },
    },
    MuiTooltip: { styleOverrides: { tooltip: { background: 'rgba(15,23,42,.92)', fontSize: 12 } } },
  },
});
