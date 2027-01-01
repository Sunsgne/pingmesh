import { delayLevel } from './api';

// 矩阵四种可切换的指标。颜色分两层: 正常格按数值大小用深浅不同的绿, 只有偏离自身基线或丢包才变黄/红,
// 所以长途链路延迟高只会更绿, 不会被误看成故障。
export const METRIC_ABS = 'abs';
export const METRIC_LOSS = 'loss';
export const METRIC_JITTER = 'jitter';
export const METRIC_DRIFT = 'drift';

export const GREENS = ['#eaf6ef', '#d5ecde', '#bbdfca', '#9dd0b2'];
export const WARN_BG = '#fef4e0';
export const BAD_BG = '#fdecee';
const STEPS = { [METRIC_ABS]: [15, 50, 100], [METRIC_JITTER]: [1, 5, 10] };

/** 异常格的成因: 丢包优先于延迟; 都没有返回空串 */
export function cellFault(cell) {
  if ((Number(cell.loss) || 0) >= 5) return 'loss';
  return delayLevel(cell.avgdelay, 0, cell.baseline) >= 2 ? 'delay' : '';
}

export function cellHeat(cell, metric) {
  const fault = cellFault(cell);
  if (fault === 'loss') return { bg: BAD_BG, fg: '#d1293d' };
  if (fault === 'delay') return { bg: WARN_BG, fg: '#b45309' };
  const steps = STEPS[metric];
  const v = Number(metric === METRIC_JITTER ? cell.jitter : cell.avgdelay) || 0;
  return { bg: GREENS[steps ? steps.filter((x) => v >= x).length : 0], fg: '#14181f' };
}

// 紧凑延迟数字：>=10 取整，<10 保留 1 位
function shortMs(v) {
  const n = Number(v) || 0;
  if (n >= 100) return String(Math.round(n));
  if (n >= 10) return n.toFixed(0);
  return n.toFixed(1);
}

export function cellText(cell, metric) {
  const loss = Number(cell.loss) || 0;
  if (metric === METRIC_LOSS) return loss > 0 ? lossShort(loss) : '0';
  if (loss >= 99.5) return '✕';
  if (metric === METRIC_JITTER) return shortMs(cell.jitter);
  if (metric === METRIC_DRIFT) {
    const base = Number(cell.baseline) || 0;
    if (base <= 0) return '·';
    const delta = Math.round((Number(cell.avgdelay) || 0) - base);
    return delta > 0 ? `+${delta}` : String(delta);
  }
  return shortMs(cell.avgdelay);
}

function lossShort(loss) {
  if (loss >= 10) return Math.round(loss) + '%';
  return loss.toFixed(1) + '%';
}
