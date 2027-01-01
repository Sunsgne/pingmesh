import { clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs) {
  return twMerge(clsx(inputs));
}

// 节点名前缀(IATA)对应的城市; 认不出就不显示, 不猜
const CITY = {
  SIN: '新加坡', HKG: '香港', TPE: '台北', CAN: '广州', SZX: '深圳', PVG: '上海', SHA: '上海', PEK: '北京', BJS: '北京',
  TYO: '东京', NRT: '东京', HND: '东京', OSA: '大阪', KIX: '大阪', SEL: '首尔', ICN: '首尔', LAX: '洛杉矶', SJC: '圣何塞',
  SEA: '西雅图', NYC: '纽约', FRA: '法兰克福', LON: '伦敦', LHR: '伦敦', AMS: '阿姆斯特丹', PAR: '巴黎', SYD: '悉尼',
  KUL: '吉隆坡', BKK: '曼谷', CGK: '雅加达', MNL: '马尼拉', HAN: '河内', SGN: '胡志明市', CTU: '成都', HGH: '杭州', NKG: '南京', WUH: '武汉', XIY: '西安',
};
export function cityOf(name) {
  return CITY[String(name || '').substring(0, 3).toUpperCase()] || '';
}
