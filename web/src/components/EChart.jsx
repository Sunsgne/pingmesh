import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';

// ECharts 封装: echarts 由 /assets/js/echarts.min.js 全局提供(含 world 地图注册)。
// 兜底等待 window.echarts 就绪，避免 defer 脚本晚于 React 挂载导致白屏报错。
const EChart = forwardRef(function EChart({ option, height = 150, style, onEvents, initOpts, notMerge = true }, ref) {
  const el = useRef(null);
  const chart = useRef(null);
  const events = useRef(onEvents);
  events.current = onEvents;
  const [ready, setReady] = useState(() => !!window.echarts);
  const [failed, setFailed] = useState(false);

  useImperativeHandle(ref, () => ({ get instance() { return chart.current; } }), []);

  useEffect(() => {
    if (ready) return undefined;
    let alive = true;
    let tries = 0;
    const timer = setInterval(() => {
      if (!alive) return;
      if (window.echarts) {
        clearInterval(timer);
        setReady(true);
      } else if (++tries > 160) {
        clearInterval(timer);
        setFailed(true); // 约 8 秒仍未就绪: 不再空白等待, 给出可见提示
      }
    }, 50);
    return () => { alive = false; clearInterval(timer); };
  }, [ready]);

  useEffect(() => {
    if (!ready || !window.echarts || !el.current) return undefined;
    const c = window.echarts.init(el.current, null, initOpts);
    chart.current = c;
    const names = Object.keys(events.current || {});
    names.forEach((n) => c.on(n, (p) => events.current && events.current[n] && events.current[n](p, c)));
    if (option) c.setOption(option, notMerge);
    const ro = new ResizeObserver(() => { if (!c.isDisposed()) c.resize(); });
    ro.observe(el.current);
    return () => {
      ro.disconnect();
      c.dispose();
      chart.current = null;
    };
  }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (chart.current && !chart.current.isDisposed() && option) chart.current.setOption(option, notMerge);
  }, [option, notMerge]);

  return (
    <div ref={el} style={{ width: '100%', height, position: 'relative', ...style }}>
      {failed && (
        <div style={{
          position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontSize: 12.5, color: '#991b1b', background: '#fff5f5', borderRadius: 8, textAlign: 'center', padding: 8,
        }}>
          图表组件加载失败，请刷新页面重试
        </div>
      )}
    </div>
  );
});

export default EChart;
