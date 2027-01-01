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

const line = (name, color, extra) => ({
  name, type: 'line', animation: false, showSymbol: false, smooth: true, connectNulls: false, clip: true,
  emphasis: { disabled: true }, itemStyle: { color }, ...extra,
});

// 历史曲线大图, 对应旧版 openPingChart
export function bigChartOption(raw) {
  const d = trimTrailingGap(raw);
  const lc = (d && d.lastcheck) || [];
  const span = lc.length > 1 ? toTime(lc[lc.length - 1]) - toTime(lc[0]) : 0;
  // 横轴只显示 时:分 (跨度超过 1 天带 月-日), 完整时间留在提示框里, 窄屏也不会被裁
  const shortLabel = (v) => { const s = String(v); return s.length < 16 ? s : span > 24 * 3600e3 ? s.substring(5, 16) : s.substring(11, 16); };
  return {
    animation: false,
    tooltip: {
      trigger: 'axis', renderMode: 'richText', backgroundColor: 'rgba(15,23,42,.92)', borderWidth: 0, padding: [10, 14],
      textStyle: { color: '#e2e8f0', fontSize: 12 }, confine: true, transitionDuration: 0, showDelay: 0, hideDelay: 0,
      axisPointer: {
        type: 'cross', animation: false, snap: true,
        label: {
          show: true, backgroundColor: palette.primary, precision: 2,
          formatter: (p) => (p.axisDimension === 'y' ? fmtChartVal(p.value) : p.value),
        },
        crossStyle: { color: palette.text3, type: 'dashed' },
      },
      formatter: (params) => {
        if (!params || !params.length) return '';
        const lines = [params[0].axisValueLabel || params[0].name || ''];
        params.forEach((p) => lines.push(`${p.marker} ${p.seriesName}  ${p.seriesName === '丢包率' ? fmtLossPct(p.value) : fmtChartVal(p.value) + ' ms'}`));
        return lines.join('\n');
      },
    },
    legend: {
      // 6.x 起图例默认沉到底部, 会压住时间轴; 固定在绘图区上方
      top: 0,
      data: ['最大延迟', '平均延迟', '最小延迟', '丢包率', '抖动'],
      selected: { 最大延迟: false, 最小延迟: false },
      icon: 'roundRect', itemWidth: 14, itemHeight: 8, textStyle: { color: palette.text2, fontSize: 12 }, type: 'scroll',
    },
    grid: { left: 12, right: 16, top: 52, bottom: 56, containLabel: true },
    // 框选放大: 弹窗在图上按住拖动选出时间段, 松开后按该时间段重新查询(粒度随之变细)
    toolbox: { show: false, feature: { brush: { type: ['lineX'] } } },
    brush: {
      xAxisIndex: 0, brushType: 'lineX', brushMode: 'single', transformable: false, throttleType: 'debounce',
      brushStyle: { borderWidth: 1, color: 'rgba(0,135,58,.12)', borderColor: 'rgba(0,135,58,.6)' },
      outOfBrush: { colorAlpha: 1 },
    },
    dataZoom: [{
      type: 'slider', height: 20, bottom: 8, borderColor: 'transparent', backgroundColor: '#f0f1f3',
      fillerColor: 'rgba(0,135,58,.15)', handleStyle: { color: palette.primary2 }, moveHandleStyle: { color: '#bbdfca' },
      dataBackground: { lineStyle: { color: '#c9ced6' }, areaStyle: { color: '#e6e8eb' } },
      selectedDataBackground: { lineStyle: { color: '#86c9a0' }, areaStyle: { color: '#d5ecde' } }, realtime: false, throttle: 100, filterMode: 'none',
    }],
    xAxis: {
      data: (d && d.lastcheck) || [], boundaryGap: false, axisLine: { lineStyle: { color: palette.border } },
      axisLabel: { color: palette.text3, fontSize: 11, hideOverlap: true, margin: 8, showMinLabel: true, showMaxLabel: true, alignMinLabel: 'left', alignMaxLabel: 'right', formatter: shortLabel },
      axisTick: { show: false },
    },
    yAxis: [
      {
        type: 'value', name: '延迟(ms)', min: 0, scale: false, position: 'left', nameTextStyle: { color: palette.text3 },
        axisLabel: { color: palette.text3, fontSize: 11, hideOverlap: true, formatter: fmtChartVal }, splitLine: { lineStyle: { color: '#f0f1f3' } },
      },
      {
        type: 'value', name: '丢包率(%)', min: 0, max: 100, position: 'right', nameTextStyle: { color: palette.text3 },
        axisLabel: { formatter: (v) => fmtLossPct(v), color: palette.text3, fontSize: 11, hideOverlap: true }, splitLine: { show: false },
      },
    ],
    series: [
      line('最大延迟', '#86c9a0', { areaStyle: { opacity: 0.12 }, lineStyle: { width: 1.2 }, data: bridged(d && d.maxdelay) }),
      line('最小延迟', '#b5dcc4', { areaStyle: { opacity: 0.12 }, lineStyle: { width: 1.2 }, data: bridged(d && d.mindelay) }),
      line('平均延迟', palette.primary2, { lineStyle: { width: 1.8 }, areaStyle: gradient(0.14), data: bridged(d && d.avgdelay) }),
      line('丢包率', palette.red, { yAxisIndex: 1, smooth: false, lineStyle: { width: 1.8, type: 'dashed' }, data: bridged(d && d.losspk) }),
      line('抖动', palette.yellow, { lineStyle: { width: 1.6 }, data: bridged((d && d.jitter) || []) }),
    ],
  };
}

export function aggregationHint(step) {
  step = parseInt(step, 10) || 0;
  if (step <= 10) return '';
  const label = step >= 3600 ? step / 3600 + ' 小时' : step >= 60 ? step / 60 + ' 分钟' : step + ' 秒';
  return `长跨度已按 ${label} 聚合显示`;
}
