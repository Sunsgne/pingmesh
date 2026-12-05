// 客户端全矩阵故障点交叉定位引擎（与后端 Go DiagnoseMatrix 算法同构）
// 支持对 PingMesh 当前/任意历史时间窗矩阵数据做零延迟根因分析：
// - 节点双向异常 (node_both)
// - 节点出向异常 (node_out)
// - 节点入向异常 (node_in)
// - 孤立双向链路 (link_bi)
// - 孤立单向链路 (link_uni)

const KIND_LABELS = {
  node_both: '节点双向异常',
  node_out: '节点出向异常',
  node_in: '节点入向异常',
  link_bi: '双向链路异常',
  link_uni: '单向链路异常',
};

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function endKey(ip, name) {
  return ip ? `ip:${ip}` : `name:${name}`;
}

export function diagnoseMatrixCells(cells) {
  const nodes = new Map();
  const ensure = (ip, name) => {
    const k = endKey(ip, name);
    let n = nodes.get(k);
    if (!n) {
      n = { key: k, ip: ip || '', label: name || ip || '', outOK: 0, outBad: 0, inOK: 0, inBad: 0 };
      nodes.set(k, n);
    }
    if (name) n.label = name;
    if (ip && !n.ip) n.ip = ip;
    return n;
  };

  const cellExists = new Set();
  const cellOK = new Map();
  const badCells = [];

  for (const c of cells) {
    const a = ensure(c.fromIP, c.fromName);
    const b = ensure(c.toIP, c.toName);
    const dk = `${a.key}->${b.key}`;
    cellExists.add(dk);
    cellOK.set(dk, !!c.ok);
    if (c.ok) {
      a.outOK++;
      b.inOK++;
    } else {
      a.outBad++;
      b.inBad++;
      badCells.push(c);
    }
  }

  if (badCells.length === 0) {
    return {
      status: 'healthy',
      headline: '全网正常',
      summary: `当前矩阵 ${cells.length} / ${cells.length} 条链路均无异常。`,
      total_cells: cells.length,
      bad_cells: 0,
      suspects: [],
    };
  }

  const peerInnocence = (nodeKey, exceptKey) => {
    let okN = 0;
    let totalN = 0;
    for (const c of cells) {
      const ak = endKey(c.fromIP, c.fromName);
      const bk = endKey(c.toIP, c.toName);
      if ((ak === nodeKey && bk !== exceptKey) || (bk === nodeKey && ak !== exceptKey)) {
        totalN++;
        if (c.ok) okN++;
      }
    }
    return totalN === 0 ? 0.5 : okN / totalN;
  };

  const rowColEvidence = (selfKey, exceptKey, label) => {
    let rOK = 0; let rBad = 0; let cOK = 0; let cBad = 0;
    for (const c of cells) {
      const ak = endKey(c.fromIP, c.fromName);
      const bk = endKey(c.toIP, c.toName);
      if (ak === selfKey && bk !== exceptKey) { if (c.ok) rOK++; else rBad++; }
      if (bk === selfKey && ak !== exceptKey) { if (c.ok) cOK++; else cBad++; }
    }
    return `行 ${label} ${rOK} 正常 / ${rBad} 异常；列 ${label} ${cOK} 正常 / ${cBad} 异常`;
  };

  const rem = badCells.map(() => true);
  let remCount = badCells.length;
  const picked = new Set();
  const suspects = [];

  for (let iter = 0; iter < 5 && remCount >= 2; iter++) {
    const outIdx = new Map();
    const inIdx = new Map();
    for (let i = 0; i < rem.length; i++) {
      if (!rem[i]) continue;
      const c = badCells[i];
      const ak = endKey(c.fromIP, c.fromName);
      const bk = endKey(c.toIP, c.toName);
      if (!outIdx.has(ak)) outIdx.set(ak, []);
      if (!inIdx.has(bk)) inIdx.set(bk, []);
      outIdx.get(ak).push(i);
      inIdx.get(bk).push(i);
    }

    let best = null;
    const consider = (cand) => {
      if (!best || cand.score > best.score + 1e-6 ||
        (Math.abs(cand.score - best.score) <= 1e-6 && cand.indices.length > best.indices.length) ||
        (Math.abs(cand.score - best.score) <= 1e-6 && cand.indices.length === best.indices.length && nodes.get(cand.nodeKey).label < nodes.get(best.nodeKey).label)) {
        best = cand;
      }
    };

    for (const [nk, n] of nodes.entries()) {
      if (picked.has(nk)) continue;
      const oList = outIdx.get(nk) || [];
      const iList = inIdx.get(nk) || [];
      if (oList.length + iList.length < 2) continue;

      if (oList.length > 0 && iList.length > 0) {
        const allIdx = [...oList, ...iList];
        const peers = new Set();
        let innSum = 0;
        for (const idx of allIdx) {
          const c = badCells[idx];
          const ak = endKey(c.fromIP, c.fromName);
          const bk = endKey(c.toIP, c.toName);
          const pk = bk === nk ? ak : bk;
          peers.add(pk);
          innSum += peerInnocence(pk, nk);
        }
        const avgInn = innSum / allIdx.length;
        if (peers.size >= 3 || (peers.size === 2 && allIdx.length >= 3 && avgInn >= 0.70)) {
          const mRate = (n.outBad + n.inBad) / Math.max(1, n.outOK + n.outBad + n.inOK + n.inBad);
          const score = allIdx.length * (1 + 0.6 * avgInn) + peers.size * 0.8 + mRate * 2.0;
          consider({ nodeKey: nk, kind: 'node_both', indices: allIdx, peers, score, avgInn, revOK: 0 });
        }
      }

      if (oList.length >= 2 && !(iList.length >= 2 && oList.length >= 2)) {
        const peers = new Set();
        let innSum = 0;
        let revOK = 0;
        for (const idx of oList) {
          const c = badCells[idx];
          const bk = endKey(c.toIP, c.toName);
          peers.add(bk);
          innSum += peerInnocence(bk, nk);
          const rk = `${bk}->${nk}`;
          if (cellExists.has(rk) && cellOK.get(rk)) revOK++;
        }
        const avgInn = innSum / oList.length;
        if (peers.size >= 3 || (peers.size === 2 && avgInn >= 0.80 && (revOK >= 1 || n.inBad === 0))) {
          const outRate = n.outBad / Math.max(1, n.outOK + n.outBad);
          const score = oList.length * (1 + 0.65 * avgInn) + peers.size * 0.75 + revOK * 0.35 + outRate * 1.5;
          consider({ nodeKey: nk, kind: 'node_out', indices: oList, peers, score, avgInn, revOK });
        }
      }

      if (iList.length >= 2 && !(iList.length >= 2 && oList.length >= 2)) {
        const peers = new Set();
        let innSum = 0;
        let revOK = 0;
        for (const idx of iList) {
          const c = badCells[idx];
          const ak = endKey(c.fromIP, c.fromName);
          peers.add(ak);
          innSum += peerInnocence(ak, nk);
          const rk = `${nk}->${ak}`;
          if (cellExists.has(rk) && cellOK.get(rk)) revOK++;
        }
        const avgInn = innSum / iList.length;
        if (peers.size >= 3 || (peers.size === 2 && avgInn >= 0.80 && (revOK >= 1 || n.outBad === 0))) {
          const inRate = n.inBad / Math.max(1, n.inOK + n.inBad);
          const score = iList.length * (1 + 0.65 * avgInn) + peers.size * 0.75 + revOK * 0.35 + inRate * 1.5;
          consider({ nodeKey: nk, kind: 'node_in', indices: iList, peers, score, avgInn, revOK });
        }
      }
    }

    if (!best) break;
    const n = nodes.get(best.nodeKey);
    picked.add(best.nodeKey);

    const covered = [];
    let maxLoss = 0;
    let maxDelay = 0;
    for (const idx of best.indices) {
      rem[idx] = false;
      remCount--;
      const c = badCells[idx];
      covered.push(`${c.fromIP}|${c.toIP}`);
      if ((c.loss || 0) > maxLoss) maxLoss = c.loss || 0;
      if ((c.delay || 0) > maxDelay) maxDelay = c.delay || 0;
    }

    let baseConf = 70 + (best.peers.size >= 5 ? 14 : best.peers.size >= 3 ? 9 : 3) + 14 * best.avgInn;
    if (best.kind === 'node_both' && n.outBad >= 2 && n.inBad >= 2) baseConf += 4;
    if (best.kind === 'node_out' && (n.inBad === 0 || best.revOK >= best.indices.length)) baseConf += 5;
    if (best.kind === 'node_in' && (n.outBad === 0 || best.revOK >= best.indices.length)) baseConf += 5;

    const innPct = Math.round(best.avgInn * 100);
    let ev = `行 ${n.label} ${n.outOK} 正常 / ${n.outBad} 异常；列 ${n.label} ${n.inOK} 正常 / ${n.inBad} 异常`;
    if (best.kind === 'node_out') ev += `；影响 ${best.peers.size} 个目标（其余方向 ${innPct}% 正常${best.revOK ? `，${best.revOK} 条反向正常` : ''}）`;
    else if (best.kind === 'node_in') ev += `；影响 ${best.peers.size} 个源站（其余方向 ${innPct}% 正常${best.revOK ? `，${best.revOK} 条反向正常` : ''}）`;
    else ev += `；影响 ${best.peers.size} 个对端（对端其余方向 ${innPct}% 正常）`;

    suspects.push({
      kind: best.kind,
      kind_label: KIND_LABELS[best.kind],
      node: n.label,
      ip: n.ip,
      confidence: clamp(Math.round(baseConf), 65, 99),
      covered: best.indices.length,
      peers: best.peers.size,
      row_ok: n.outOK,
      row_bad: n.outBad,
      col_ok: n.inOK,
      col_bad: n.inBad,
      max_loss: maxLoss,
      max_delay: maxDelay,
      evidence: ev,
      cells: covered,
    });
  }

  // 残余按点对收口
  const pairs = new Map();
  for (let i = 0; i < rem.length; i++) {
    if (!rem[i]) continue;
    const c = badCells[i];
    const ak = endKey(c.fromIP, c.fromName);
    const bk = endKey(c.toIP, c.toName);
    const fwd = ak < bk;
    const lo = fwd ? ak : bk;
    const hi = fwd ? bk : ak;
    const pk = `${lo}|${hi}`;
    let p = pairs.get(pk);
    if (!p) {
      p = {
        aKey: lo, bKey: hi,
        aIP: fwd ? c.fromIP : c.toIP, bIP: fwd ? c.toIP : c.fromIP,
        aName: fwd ? c.fromName : c.toName, bName: fwd ? c.toName : c.fromName,
        abBad: false, baBad: false,
        abOK: cellExists.has(`${lo}->${hi}`) && cellOK.get(`${lo}->${hi}`),
        baOK: cellExists.has(`${hi}->${lo}`) && cellOK.get(`${hi}->${lo}`),
        maxLoss: 0, maxDelay: 0, cells: [],
      };
      pairs.set(pk, p);
    }
    if (fwd) p.abBad = true; else p.baBad = true;
    p.maxLoss = Math.max(p.maxLoss, c.loss || 0);
    p.maxDelay = Math.max(p.maxDelay, c.delay || 0);
    p.cells.push(`${c.fromIP}|${c.toIP}`);
  }

  for (const p of Array.from(pairs.values()).sort((x, y) => x.aName.localeCompare(y.aName))) {
    const avgInn = (peerInnocence(p.aKey, p.bKey) + peerInnocence(p.bKey, p.aKey)) / 2;
    if (p.abBad && p.baBad) {
      suspects.push({
        kind: 'link_bi',
        kind_label: KIND_LABELS.link_bi,
        node: p.aName, ip: p.aIP, peer: p.bName, peer_ip: p.bIP,
        confidence: clamp(Math.round(65 + 33 * avgInn), 60, 98),
        covered: p.cells.length, peers: 1,
        max_loss: p.maxLoss, max_delay: p.maxDelay,
        evidence: `${rowColEvidence(p.aKey, p.bKey, p.aName)}；${rowColEvidence(p.bKey, p.aKey, p.bName)}`,
        cells: p.cells,
      });
    } else {
      const fKey = p.abBad ? p.aKey : p.bKey;
      const tKey = p.abBad ? p.bKey : p.aKey;
      const fIP = p.abBad ? p.aIP : p.bIP;
      const tIP = p.abBad ? p.bIP : p.aIP;
      const fName = p.abBad ? p.aName : p.bName;
      const tName = p.abBad ? p.bName : p.aName;
      const revOK = p.abBad ? p.baOK : p.abOK;
      suspects.push({
        kind: 'link_uni',
        kind_label: KIND_LABELS.link_uni,
        node: fName, ip: fIP, peer: tName, peer_ip: tIP,
        confidence: clamp(Math.round(62 + (revOK ? 8 : 0) + 26 * avgInn), 58, 96),
        covered: p.cells.length, peers: 1,
        max_loss: p.maxLoss, max_delay: p.maxDelay,
        evidence: `${rowColEvidence(fKey, tKey, fName)}；${rowColEvidence(tKey, fKey, tName)}`,
        cells: p.cells,
      });
    }
  }

  return {
    status: 'incident',
    headline: suspects.length === 1
      ? (suspects[0].kind.startsWith('node_') ? `节点 ${suspects[0].node}` : `${suspects[0].node} ${suspects[0].kind === 'link_bi' ? '↔' : '→'} ${suspects[0].peer}`)
      : `定位到 ${suspects.length} 处故障点`,
    summary: `矩阵分析共识别 ${suspects.length} 处故障点，覆盖 ${badCells.length} / ${cells.length} 条异常链路`,
    total_cells: cells.length,
    bad_cells: badCells.length,
    suspects,
  };
}
