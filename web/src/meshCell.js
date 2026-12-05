import { delayRisePct, fmtMs } from './api';

// 矩阵两种可切换的观察口径：
//   abs   —— 绝对时延热力图(ms)：按链路真实延迟/丢包着色，看“量级有多大”
//   drift —— 基线漂移雷达(Δms)：按相对各自基线的漂移着色，看“比平时差了多少”，
//            即便长途链路绝对值天然很高，只要偏离自身基线就会立刻点亮，一眼定位劣化。
export const METRIC_ABS = 'abs';
export const METRIC_DRIFT = 'drift';

// 柔和的 NOC 热力色阶（浅底深字），0=健康 → 4=严重
const HEAT = [
  { bg: '#e8f8f0', fg: '#0f766e' },
  { bg: '#d1fae5', fg: '#047857' },
  { bg: '#fef3c7', fg: '#92400e' },
  { bg: '#fed7aa', fg: '#9a3412' },
  { bg: '#fecaca', fg: '#991b1b' },
];
const HEAT_IMPROVED = { bg: '#e0f2fe', fg: '#075985' }; // 快于基线
const HEAT_NEUTRAL = { bg: '#eef2f7', fg: '#64748b' }; // 暂无基线

function absLevel(cell) {
  const d = Number(cell.avgdelay) || 0;
  const loss = Number(cell.loss) || 0;
  if (loss >= 50 || d >= 300) return 4;
  if (loss >= 20 || d >= 200) return 3;
  if (loss >= 5 || d >= 100) return 2;
  if (d >= 40) return 1;
  return 0;
}

function driftLevel(cell) {
  const rise = delayRisePct(cell.avgdelay, cell.baseline);
  const loss = Number(cell.loss) || 0;
  let k = 0;
  if (rise != null) {
    if (rise >= 30) k = 4;
    else if (rise >= 20) k = 3;
    else if (rise >= 10) k = 2;
    else if (rise >= 5) k = 1;
  }
  if (loss >= 50) k = Math.max(k, 4);
  else if (loss >= 20) k = Math.max(k, 3);
  else if (loss >= 5) k = Math.max(k, 2);
  return { k, rise, loss };
}

// 返回某格在指定口径下的配色
export function cellHeat(cell, metric) {
  if (metric === METRIC_DRIFT) {
    const { k, rise, loss } = driftLevel(cell);
    if (k === 0) {
      if (rise != null && rise <= -5) return HEAT_IMPROVED;
      if (rise == null && loss < 5) return HEAT_NEUTRAL;
    }
    return HEAT[k];
  }
  return HEAT[absLevel(cell)];
}

// 紧凑延迟数字：>=10 取整，<10 保留 1 位
function shortMs(v) {
  const n = Number(v) || 0;
  if (n >= 100) return String(Math.round(n));
  if (n >= 10) return n.toFixed(0);
  return n.toFixed(1);
}

// 返回某格在指定口径下要显示的主数字 + 副标（丢包）
export function cellText(cell, metric) {
  const loss = Number(cell.loss) || 0;
  const sub = loss > 0 ? (loss >= 99.5 ? '丢' : lossShort(loss)) : '';
  if (metric === METRIC_DRIFT) {
    const base = Number(cell.baseline) || 0;
    if (base <= 0) return { main: '·', sub, muted: true };
    const delta = Math.round((Number(cell.avgdelay) || 0) - base);
    const main = delta > 0 ? '+' + delta : String(delta);
    return { main, sub };
  }
  return { main: shortMs(cell.avgdelay), sub };
}

function lossShort(loss) {
  if (loss >= 10) return Math.round(loss) + '%';
  return loss.toFixed(1) + '%';
}

// 升序数组的分位数（线性插值）
export function pctl(sorted, p) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

export function fmtPctl(v) {
  if (v == null) return '-';
  return fmtMs(v) + ' ms';
}
