import { palette } from './theme';
import { chartAxisLabels, fmtChartVal, fmtLossPct, sanitizeSeries } from './api';

// 不做前端降采样(LTTB 会按像素丢点, 坐标轴提示框在被丢掉的时刻就缺了某条曲线);
// 服务端已把长跨度聚合到 ≤2160 点, 直接全量绘制即可。

// 断档画成断开(不再把中断连成一条平线); 只补 1~2 个桶的零星空缺, 避免曲线碎成虚线
function bridged(arr, maxGap = 2) {
  const out = sanitizeSeries(arr);
  let i = 0;
  while (i < out.length) {
    if (out[i] !== null) { i++; continue; }
    let j = i;
    while (j < out.length && out[j] === null) j++;
    if (i > 0 && j < out.length && j - i <= maxGap) {
      for (let k = i; k < j; k++) out[k] = out[i - 1] + ((out[j] - out[i - 1]) * (k - i + 1)) / (j - i + 1);
    }
    i = j;
  }
  return out;
}

const gradient = (alpha) => {
  try {
    return {
      color: new window.echarts.graphic.LinearGradient(0, 0, 0, 1, [
        { offset: 0, color: `rgba(0,135,58,${alpha})` },
        { offset: 1, color: 'rgba(0,135,58,.02)' },
      ]),
    };
  } catch (e) {
    return { color: 'rgba(0,135,58,.15)' };
  }
};

const SERIES_KEYS = ['maxdelay', 'mindelay', 'avgdelay', 'losspk', 'jitter'];
const isNum = (v) => v !== '-' && v !== '' && v != null && !Number.isNaN(parseFloat(v));
const toTime = (s) => new Date(String(s).replace(' ', 'T') + '+08:00').getTime();

/**
 * 去掉末尾尚未入库的空桶(当前采样周期 + 节点上报延迟), 避免曲线右侧留一截空白。
 * 空白超过 3 分钟视为真实中断, 保留以便看出节点断了。
 */
export function trimTrailingGap(d, maxGapSec = 180) {
  if (!d || !d.lastcheck || !d.lastcheck.length) return d;
  const n = d.lastcheck.length;
  let last = -1;
  for (let i = n - 1; i >= 0; i--) {
    if (isNum((d.avgdelay || [])[i]) || isNum((d.losspk || [])[i])) { last = i; break; }
  }
  if (last < 0 || last === n - 1) return d;
  const gap = (toTime(d.lastcheck[n - 1]) - toTime(d.lastcheck[last])) / 1000;
  if (!(gap > 0 && gap <= maxGapSec)) return d;
  const out = { ...d, lastcheck: d.lastcheck.slice(0, last + 1) };
  SERIES_KEYS.forEach((k) => { if (Array.isArray(d[k])) out[k] = d[k].slice(0, last + 1); });
  return out;
}

function miniTooltip(params) {
  params = Array.isArray(params) ? params : params ? [params] : [];
  if (!params.length) return '';
  const lines = [params[0].axisValueLabel || params[0].name || ''];
  params.forEach((p) => {
    const isLoss = p.seriesName === '丢包率' || p.seriesIndex === 1;
    lines.push(`${p.marker} ${p.seriesName || ''}  ${isLoss ? fmtLossPct(p.value) : fmtChartVal(p.value) + ' ms'}`);
  });
  return lines.join('\n');
}

// 卡片迷你图(延迟 + 丢包率), 对应旧版 miniChartOption + miniChartDataOption
// 迷你图横轴固定 5 个等距刻度(含首尾), 首尾标签贴边对齐, 不会互相挤压或被裁
function evenTicks(n, count = 5) {
  if (n <= count) return () => true;
  const keep = new Set();
  for (let k = 0; k < count; k++) keep.add(Math.round((k * (n - 1)) / (count - 1)));
  return (i) => keep.has(i);
}

export function miniChartOption(raw) {
  const d = trimTrailingGap(raw);
  const n = ((d && d.lastcheck) || []).length;
  return {
    animation: false,
    grid: { left: 6, right: 10, top: 14, bottom: 6, containLabel: true },
    tooltip: {
      // richText: 默认 HTML 模式下 \n 不换行, 三行挤成一行在窄卡片里被截断
      trigger: 'axis', renderMode: 'richText', backgroundColor: 'rgba(15,23,42,.92)', borderWidth: 0, padding: [8, 12],
      textStyle: { color: '#e2e8f0', fontSize: 11 }, confine: true, formatter: miniTooltip,
    },
    xAxis: {
      data: chartAxisLabels((d && d.lastcheck) || []), boundaryGap: false,
      axisLabel: { fontSize: 10, color: palette.text3, margin: 6, interval: evenTicks(n), showMinLabel: true, showMaxLabel: true, alignMinLabel: 'left', alignMaxLabel: 'right' },
      axisLine: { show: false }, axisTick: { show: false },
    },
    yAxis: [
      { type: 'value', min: 0, scale: false, axisLabel: { fontSize: 10, color: palette.text3, hideOverlap: true }, splitLine: { lineStyle: { color: '#f0f1f3' } }, splitNumber: 3 },
      { type: 'value', min: 0, max: 100, show: false },
    ],
    series: [
      {
        name: '延迟', type: 'line', animation: false, showSymbol: false, smooth: false, connectNulls: false, clip: true,
        itemStyle: { color: palette.primary2 }, lineStyle: { width: 1.6 }, areaStyle: gradient(0.14),
        data: bridged(d && d.avgdelay),
      },
      {
        name: '丢包率', type: 'line', yAxisIndex: 1, animation: false, showSymbol: false, connectNulls: false, clip: true,
        itemStyle: { color: palette.red }, lineStyle: { width: 1.4, type: 'dashed' },
        data: bridged(d && d.losspk),
      },
    ],
  };
}

// 延迟轴不从 0 起, 但至少留出数值 25% 的上下余量, 避免把零点几毫秒的正常抖动放大成剧烈波动
function delayRange(seriesList, baseline) {
  let lo = Infinity; let hi = -Infinity;
  seriesList.forEach((s) => s.values.forEach((v) => { if (v != null) { if (v < lo) lo = v; if (v > hi) hi = v; } }));
  if (baseline > 0) { lo = Math.min(lo, baseline); hi = Math.max(hi, baseline); }
  if (!Number.isFinite(lo)) return { min: 0, max: 1 };
  const pad = Math.max((hi - lo) * 0.5, hi * 0.25, 0.5);
  const unit = 10 ** Math.floor(Math.log10(pad));
  const min = Math.max(0, Math.floor((lo - pad) / unit) * unit);
  return { min, max: Math.ceil((hi + pad * 0.6) / unit) * unit };
}

/** 把另一份曲线按时间对到 lastcheck 上(正反向来自两个节点, 采样时刻会差几秒) */
export function alignSeries(lastcheck, other, key) {
  const t = ((other && other.lastcheck) || []).map(toTime);
  const v = (other && other[key]) || [];
  const tol = Math.max(10, parseInt(other && other.step, 10) || 10) * 1000;
  let k = 0;
  return lastcheck.map((s) => {
    const at = toTime(s);
    while (k + 1 < t.length && Math.abs(t[k + 1] - at) <= Math.abs(t[k] - at)) k++;
    return t.length && Math.abs(t[k] - at) <= tol ? v[k] : null;
  });
}

/**
 * 链路曲线: 延迟画线, 丢包画底部柱子(右轴给出百分比)。
 * series = [{ name, color, kind: 'ms' | 'loss', values }]; compact 用于侧边详情; slider 给触屏放大用
 */
export function linkChartOption({ lastcheck = [], series = [], baseline = 0, compact = false, slider = false }) {
  const list = series.map((s) => ({ ...s, values: s.kind === 'loss' ? sanitizeSeries(s.values) : bridged(s.values) }));
  const ms = list.filter((s) => s.kind === 'ms');
  const peak = Math.max(0, ...list.filter((s) => s.kind === 'loss').map((s) => s.values.reduce((a, v) => Math.max(a, v || 0), 0)));
  const lossMax = [5, 10, 25, 50, 100].find((v) => peak <= v) || 100;
  const { min, max } = delayRange(ms, baseline);
  const span = lastcheck.length > 1 ? toTime(lastcheck[lastcheck.length - 1]) - toTime(lastcheck[0]) : 0;
  const shortLabel = (v) => { const s = String(v); return s.length < 16 ? s : span > 24 * 3600e3 ? s.substring(5, 16) : s.substring(11, 16); };
  const fs = compact ? 10 : 11;
  return {
    animation: false,
    grid: { left: 4, right: compact ? 4 : 10, top: 12, bottom: slider ? 40 : 4, containLabel: true },
    tooltip: {
      trigger: 'axis', renderMode: 'richText', backgroundColor: '#fff', borderColor: palette.border, borderWidth: 1, padding: [8, 12],
      textStyle: { color: palette.text, fontSize: 12 }, confine: true, transitionDuration: 0,
      // 触屏: 提示框贴到手指另一侧的上方, 不挡住正在看的位置
      ...(slider ? { position: (pt, _p, _d, _r, size) => [pt[0] < size.viewSize[0] / 2 ? size.viewSize[0] - size.contentSize[0] - 4 : 4, 0] } : {}),
      axisPointer: { lineStyle: { color: '#c9ced6' } },
      formatter: (params) => {
        if (!params || !params.length) return '';
        return [params[0].axisValueLabel || params[0].name || '',
          ...params.map((p) => `${p.marker} ${p.seriesName}  ${list[p.seriesIndex].kind === 'loss' ? fmtLossPct(p.value) : `${fmtChartVal(p.value)} ms`}`)].join('\n');
      },
    },
    toolbox: { show: false, feature: { brush: { type: ['lineX'] } } },
    ...(compact || slider ? {} : {
      brush: {
        xAxisIndex: 0, brushType: 'lineX', brushMode: 'single', transformable: false, throttleType: 'debounce',
        brushStyle: { borderWidth: 1, color: 'rgba(0,135,58,.12)', borderColor: 'rgba(0,135,58,.6)' }, outOfBrush: { colorAlpha: 1 },
      },
    }),
    ...(slider ? {
      dataZoom: [{
        type: 'slider', height: 20, bottom: 4, borderColor: 'transparent', backgroundColor: '#f0f1f3', showDataShadow: false,
        fillerColor: 'rgba(0,135,58,.15)', handleStyle: { color: palette.primary2 }, moveHandleStyle: { color: '#bbdfca' },
        realtime: false, throttle: 100, filterMode: 'none',
      }],
    } : {}),
    xAxis: {
      type: 'category', data: lastcheck, boundaryGap: false, axisLine: { show: false }, axisTick: { show: false },
      axisLabel: { color: palette.text3, fontSize: fs, margin: 10, interval: evenTicks(lastcheck.length, compact ? 3 : 5), showMinLabel: true, showMaxLabel: true, alignMinLabel: 'left', alignMaxLabel: 'right', formatter: shortLabel },
    },
    yAxis: [
      { type: 'value', min, max, splitNumber: compact ? 2 : 4, axisLabel: { color: palette.text3, fontSize: fs, hideOverlap: true, showMinLabel: false, showMaxLabel: false, formatter: (v) => String(Number(v.toFixed(2))) }, splitLine: { lineStyle: { color: '#f0f1f3' } } },
      // 丢包柱只占下方三分之一; 只标 0~峰值档位的刻度
      { type: 'value', min: 0, max: lossMax * 3, interval: lossMax, show: peak > 0, axisLabel: { color: palette.text3, fontSize: fs, formatter: (v) => (v === lossMax ? `丢包\n${v}%` : '') }, axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: false } },
    ],
    series: list.map((s, i) => (s.kind === 'loss'
      ? { name: s.name, type: 'bar', yAxisIndex: 1, data: s.values, barMinWidth: 1, barMaxWidth: 6, barGap: '-100%', itemStyle: { color: s.color, opacity: 0.85 } }
      : {
        name: s.name, type: 'line', data: s.values, showSymbol: false, connectNulls: false, emphasis: { disabled: true },
        itemStyle: { color: s.color },
        // 两个方向数值相同时会完全重叠: 反向画成垫在下面的宽浅线, 两条都看得见
        lineStyle: s.under ? { width: 4, opacity: 0.4 } : { width: 1.6 }, z: s.under ? 2 : 3,
        ...(i === 0 && baseline > 0 ? {
          markLine: {
            silent: true, symbol: 'none', lineStyle: { color: palette.text3, type: 'dashed', width: 1 },
            label: { formatter: '基线', position: 'insideStartTop', color: palette.text3, fontSize: 10 }, data: [{ yAxis: baseline }],
          },
        } : {}),
      })),
  };
}

export function aggregationHint(step) {
  step = parseInt(step, 10) || 0;
  if (step <= 10) return '';
  const label = step >= 3600 ? step / 3600 + ' 小时' : step >= 60 ? step / 60 + ' 分钟' : step + ' 秒';
  return `长跨度已按 ${label} 聚合显示`;
}
