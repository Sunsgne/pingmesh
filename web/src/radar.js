import { delayLevel, nodeName } from './api';

/**
 * 由全网矩阵行数据构建「声呐雷达」模型（纯函数，Pingmesh / Overview 复用）。
 *
 * rows: { [srcAddr]: { cells: { [dstAddr]: cell }, error? } }   —— 即 /api/mesh/matrix.json 的 rows
 * sources: [{ Addr, Name, Ping: [...] }]   —— 探测源节点
 *
 * 返回 { blips, arcs, stats }：
 *   blips[i] = { addr, name, sev, badOut, badIn, offline, outOf, inOf, worstDelay, worstLoss }
 *   arcs[j]  = { from, to, sev }            （from/to 为 blips 下标）
 *   stats    = { nodes, links, ok, bad, offline, avg }
 */
export function buildRadarModel(cfg, rows, sources) {
  const net = (cfg && cfg.Network) || {};
  const list = (sources || []).filter(Boolean);
  const idx = {};
  list.forEach((s, i) => { idx[s.Addr] = i; });

  const blips = list.map((s) => ({
    addr: s.Addr,
    name: s.Name || nodeName(cfg, s.Addr),
    sev: 0,
    badOut: 0,
    badIn: 0,
    outOf: 0,
    inOf: 0,
    offline: false,
    worstDelay: 0,
    worstLoss: 0,
  }));

  const arcs = [];
  let links = 0;
  let bad = 0;
  let sum = 0;
  let cnt = 0;
  let offline = 0;

  for (const s of list) {
    const bi = idx[s.Addr];
    const row = rows ? rows[s.Addr] : null;
    if (row && row.error) {
      blips[bi].offline = true;
      blips[bi].sev = 4;
      offline++;
      continue;
    }
    const mon = (net[s.Addr] && net[s.Addr].Ping) || s.Ping || [];
    const monSet = new Set(mon);
    const cells = (row && row.cells) || {};
    for (const [t, c] of Object.entries(cells)) {
      if (t === s.Addr || !c || c.points === 0) continue;
      if (monSet.size > 0 && !monSet.has(t)) continue;
      const lvl = delayLevel(c.avgdelay, c.loss, c.baseline);
      links++;
      sum += c.avgdelay || 0;
      cnt++;
      blips[bi].outOf++;
      const ti = idx[t];
      if (ti != null) blips[ti].inOf++;
      if (lvl >= 3) {
        bad++;
        blips[bi].badOut++;
        blips[bi].sev = Math.max(blips[bi].sev, lvl);
        blips[bi].worstDelay = Math.max(blips[bi].worstDelay, c.avgdelay || 0);
        blips[bi].worstLoss = Math.max(blips[bi].worstLoss, c.loss || 0);
        if (ti != null) {
          blips[ti].badIn++;
          blips[ti].sev = Math.max(blips[ti].sev, lvl);
          arcs.push({ from: bi, to: ti, sev: lvl });
        }
      }
    }
  }

  return {
    blips,
    arcs,
    stats: {
      nodes: list.length,
      links,
      ok: links - bad,
      bad,
      offline,
      avg: cnt > 0 ? sum / cnt : 0,
    },
  };
}
