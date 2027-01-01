// 按节点名前缀(IATA/城市代码)归类区域, 矩阵/概览/拓扑共用同一套顺序和颜色
export const REGIONS = [
  { id: 'sea', label: '东南亚', color: '#0d9f6e', re: /^(SIN|SGP|KUL|BKK|SGN|CGK|MNL|HAN)/i },
  { id: 'hktw', label: '港澳台', color: '#5b5bd6', re: /^(HKG|TPE|MFM|KHH)/i },
  { id: 'cn', label: '中国大陆', color: '#0b84c6', re: /^(PEK|PVG|SHA|CAN|SZX|CTU|HGH|NKG|WUH|XIY|BJS|CSX|DLC|TSN)/i },
  { id: 'nea', label: '日韩', color: '#c2388a', re: /^(TYO|NRT|HND|OSA|KIX|SEL|ICN|PUS)/i },
  { id: 'global', label: '欧美', color: '#d9822b', re: /^(LAX|SJC|SEA|NYC|EWR|IAD|DFW|ORD|MIA|FRA|LON|LHR|AMS|PAR|CDG|SYD|YYZ)/i },
];
const OTHER = { id: 'other', label: '其他', color: '#566070' };

export function regionOf(name) {
  return REGIONS.find((r) => r.re.test(name || '')) || OTHER;
}

const rank = (name) => { const i = REGIONS.findIndex((r) => r.re.test(name || '')); return i < 0 ? REGIONS.length : i; };
/** 同区域相邻, 区域内按名称排序 */
export function sortByRegion(list, nameOf) {
  return [...list].sort((a, b) => rank(nameOf(a)) - rank(nameOf(b)) || nameOf(a).localeCompare(nameOf(b)));
}
