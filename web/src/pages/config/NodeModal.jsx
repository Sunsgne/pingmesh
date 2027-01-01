import { useEffect, useRef, useState } from 'react';
import { Box, Link, Radio, Table, TableBody, TableCell, TableHead, TableRow } from '@mui/material';
import { Badge, Spinner } from '../../components/ui';
import { getJSON } from '../../api';
import { mono, palette } from '../../theme';
import { PROBE_CYCLE_SEC, buildTargetRows, buildWatcherRows, groupNames, maxOcc, minToSec, probeSummary, ruleError, ruleSentence, saveNode, secToMin, trim } from './logic';
import { Btn, Chk, Field, Input, Modal, Spacer, flexRow, gridCols, hintSx, plainSx, tableSx } from './ui';

const TA_DEFAULT = { delay: '200', rise: '80', loss: '30', jitter: '', sec: '900', num: '3', src: '', pint: '', pcnt: '' };
const sectionLabel = { fontSize: 13, fontWeight: 600, color: palette.text2, m: 0 };
const cellIn = { '& .MuiOutlinedInput-input': { padding: '4px 8px' } };
const taGroupSx = { display: 'inline-flex', alignItems: 'center', gap: '4px' };
const taLabSx = { fontSize: 12, color: palette.text2, whiteSpace: 'nowrap' };
const taUnitSx = { fontSize: 11, color: palette.text3 };
const ruleCellIn = { '& .MuiOutlinedInput-input': { padding: '4px 6px', textAlign: 'center' } };

function TypeOpt({ value, cur, onPick, title, desc }) {
  const on = cur === value;
  return (
    <Box component="label" onClick={() => onPick(value)} sx={{
      display: 'block', border: `1px solid ${on ? palette.primary : palette.border}`, borderRadius: '10px', p: '12px 14px',
      cursor: 'pointer', transition: 'all .15s', fontSize: 13.5, background: on ? palette.primarySoft : 'transparent',
      '&:hover': { borderColor: on ? palette.primary : palette.primary2 },
    }}>
      <Radio size="small" checked={on} value={value} name="n-type" disableRipple sx={{ p: 0, mr: 1, '& .MuiSvgIcon-root': { fontSize: 16 } }} />
      <b>{title}</b>
      <Box component="span" sx={{ ...hintSx, display: 'block', mt: '3px' }}>{desc}</Box>
    </Box>
  );
}

export default function NodeModal({ req, onClose, cfg, onChanged, toast, onGotoImport }) {
  const [st, setSt] = useState(null);
  const [ta, setTa] = useState(TA_DEFAULT);
  const [taMore, setTaMore] = useState(false);
  const [showHelp, setShowHelp] = useState(true);
  const [asnBox, setAsnBox] = useState(null);
  const asnSeq = useRef(0);

  const lookupAsn = (raw) => {
    setAsnBox(null);
    const addr = trim(raw || '');
    if (!addr || addr === '127.0.0.1') { asnSeq.current++; return; }
    const seq = ++asnSeq.current;
    setAsnBox({ loading: true });
    getJSON('/api/asn.json?ip=' + encodeURIComponent(addr))
      .then((res) => { if (seq === asnSeq.current) setAsnBox({ res, addr }); })
      .catch(() => { if (seq === asnSeq.current) setAsnBox(null); });
  };

  useEffect(() => {
    if (!req) return;
    const addr = req.addr;
    const n = addr ? cfg.Network[addr] : { Name: '', Addr: '', Group: '', Pingmesh: false, Ping: [], Topology: [] };
    setSt({
      seq: req.seq,
      editingAddr: addr,
      title: addr ? '编辑节点 - ' + n.Name : '添加节点',
      name: n.Name || '', addr: n.Addr || '', group: n.Group || '',
      selfNode: addr === cfg.Addr,
      showHint: !!addr && addr !== cfg.Addr,
      type: addr ? (n.Pingmesh ? 'probe' : 'target') : 'probe',
      groups: buildTargetRows(cfg, n),
      watchers: buildWatcherRows(cfg, n),
      groupList: groupNames(cfg),
      search: '',
    });
    lookupAsn(n.Addr);
  }, [req]); // eslint-disable-line react-hooks/exhaustive-deps

  const open = !!req && !!st && st.seq === req.seq;
  if (!st) return <Modal open={false} onClose={onClose} title="" />;

  const set = (patch) => setSt((s) => ({ ...s, ...patch }));
  const q = st.search.trim().toLowerCase();
  const vis = (r) => q === '' || r.s.indexOf(q) >= 0;
  const mapRows = (fn) => setSt((s) => ({ ...s, groups: s.groups.map((g) => ({ ...g, rows: g.rows.map((r) => fn(r, g) || r) })) }));
  const updRow = (addr, patch) => mapRows((r) => (r.addr === addr ? { ...r, ...patch } : null));
  const visOp = (fn) => mapRows((r) => (vis(r) ? { ...r, ...fn(r) } : null));

  const allRows = [];
  st.groups.forEach((g) => g.rows.forEach((r) => allRows.push(r)));
  const onCount = allRows.filter((r) => r.on).length;

  const onSearch = (v) => {
    const nq = v.trim().toLowerCase();
    setSt((s) => ({
      ...s, search: v,
      groups: s.groups.map((g) => ({ ...g, rows: g.rows.map((r) => (nq === '' || r.s.indexOf(nq) >= 0 || !r.open ? r : { ...r, open: false })) })),
    }));
  };

  const applyTa = () => {
    const j = ta.jitter.trim();
    const sip = ta.src.trim();
    const pint = ta.pint.trim();
    const pcnt = ta.pcnt.trim();
    mapRows((r) => {
      if (!r.on) return null;
      const p = { delay: ta.delay, rise: ta.rise, loss: ta.loss, sec: ta.sec, num: ta.num };
      if (j !== '') p.jitter = j;
      if (sip !== '') p.src = sip;
      if (pint !== '') p.pint = pint;
      if (pcnt !== '') p.pcnt = pcnt;
      return { ...r, ...p };
    });
    toast('已套用阈值到 ' + onCount + ' 个目标', 'ok');
  };

  const save = () => {
    const err = saveNode(cfg, st.editingAddr, st, st.groups, st.watchers);
    if (err) { toast(err, 'err'); return; }
    onClose();
    onChanged();
    toast('已更新工作副本，记得点击「保存配置」', 'ok');
  };

  const g = cfg.Base || {};
  const asnRes = asnBox && asnBox.res;

  return (
    <Modal open={open} onClose={onClose} title={st.title} width={1420}
      actions={<><Btn onClick={onClose}>取消</Btn><Btn primary onClick={save}>确定</Btn></>}>
      <Box sx={{ ...gridCols(3), mb: 1 }}>
        <Field label="节点名称" sx={{ mb: 0 }}>
          <Input value={st.name} onChange={(v) => set({ name: v })} placeholder="如: 北京机房 / 核心网关" />
        </Field>
        <Field label="IP / 域名" sx={{ mb: 0 }}>
          <Input isMono value={st.addr} onChange={(v) => set({ addr: v })} placeholder="如: 10.0.0.1 或 gw.example.com"
            disabled={st.selfNode} title={st.selfNode ? '本机 IP 请在「基础设置」中修改' : ''} onBlur={(e) => lookupAsn(e.target.value)} />
          {st.showHint && <Box sx={hintSx}>修改地址后，其他节点对它的监测关系会自动跟随更新</Box>}
          <Box sx={{ ...hintSx, minHeight: 16 }}>
            {asnBox && asnBox.loading && <><Spinner size={11} /> 查询 ASN...</>}
            {asnRes && asnRes.status === 'true' && (
              <>🌐 <b>AS{asnRes.asn}</b> · {asnRes.holder} <Box component="span" sx={{ fontFamily: mono, fontSize: 11 }}>{asnRes.prefix}</Box>
                {asnRes.ip !== asnBox.addr && <Box component="span" sx={{ color: palette.text3 }}> (解析为 {asnRes.ip})</Box>}</>
            )}
            {asnRes && asnRes.status !== 'true' && <Box component="span" sx={{ color: palette.text3 }}>ASN: {asnRes.info || '未知'}</Box>}
          </Box>
        </Field>
        <Field label="分组（可选）" sx={{ mb: 0 }}>
          <Input value={st.group} onChange={(v) => set({ group: v })} placeholder="如: 华东 / 海外 / 核心网" inputProps={{ list: 'n-group-list' }} />
          <datalist id="n-group-list">{st.groupList.map((x) => <option key={x} value={x} />)}</datalist>
        </Field>
      </Box>

      <Field label="节点类型">
        <Box sx={{ ...gridCols(2), gap: '10px' }}>
          <TypeOpt value="probe" cur={st.type} onPick={(t) => set({ type: t })} title="探测节点" desc="部署了 PingMesh 程序，会主动 PING 监测目标，并出现在 Pingmesh 矩阵的「源」中" />
          <TypeOpt value="target" cur={st.type} onPick={(t) => set({ type: t })} title="被测目标" desc="仅作为被 PING 的对象（网关 / DNS / 服务器等），不需要部署任何程序" />
        </Box>
      </Field>

      <Box sx={{ display: st.type === 'probe' ? 'block' : 'none' }}>
        <Box sx={{ border: `1px solid ${palette.border}`, borderRadius: '10px', background: palette.primarySoft, p: showHelp ? '12px 14px' : '8px 14px', mb: 1.25 }}>
          <Box sx={{ ...flexRow }}>
            <Box component="span" sx={{ fontSize: 13.5, fontWeight: 700, color: palette.text }}>监测与告警是怎么工作的</Box>
            <Spacer />
            <Link component="button" type="button" underline="none" onClick={() => setShowHelp((v) => !v)} sx={{ fontSize: 12.5 }}>{showHelp ? '收起 ▲' : '展开说明 ▾'}</Link>
          </Box>
          {showHelp && (
            <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 1, mt: 1, '@media (max-width:720px)': { gridTemplateColumns: '1fr' } }}>
              {[
                ['①  持续探测', '本节点每 ' + PROBE_CYCLE_SEC + ' 秒 PING 一次所勾选的目标, 记录延迟 / 丢包 / 抖动, 每 ' + PROBE_CYCLE_SEC + ' 秒入库 1 个采样点。'],
                ['②  回看窗口', '判定时只看「最近 N 分钟」内的采样点 —— 这就是下方的「回看」, 和探测频率无关。'],
                ['③  累计触发', '窗口内超过阈值的采样点累计到「超标次数」时才告警, 用来过滤偶发抖动、避免误报。'],
              ].map(([t, d]) => (
                <Box key={t} sx={{ background: '#fff', border: `1px solid ${palette.border}`, borderRadius: '8px', p: '9px 11px' }}>
                  <Box sx={{ fontSize: 12.5, fontWeight: 700, color: palette.primary, mb: '3px' }}>{t}</Box>
                  <Box sx={{ fontSize: 12, color: palette.text2, lineHeight: 1.55 }}>{d}</Box>
                </Box>
              ))}
            </Box>
          )}
        </Box>
        <Box sx={{ ...flexRow, mb: 1, flexWrap: 'wrap' }}>
          <Box component="label" sx={sectionLabel}>本节点监测哪些目标</Box>
          <Spacer />
          <Input dense width={200} value={st.search} onChange={onSearch} placeholder="搜索名称 / IP / 分组..." sx={{ '& .MuiOutlinedInput-input': { padding: '5px 10px' } }} />
          <Btn sm onClick={() => visOp(() => ({ on: true }))}>全选</Btn>
          <Btn sm onClick={() => visOp(() => ({ on: false }))}>全不选</Btn>
          <Btn sm onClick={() => visOp((r) => ({ on: !r.on }))}>反选</Btn>
          <Btn sm onClick={() => visOp((r) => ({ on: r.probe }))}>仅探测节点</Btn>
          <Btn sm onClick={() => visOp((r) => (r.mutual !== null ? { mutual: true } : {}))}>互PING全选</Btn>
        </Box>
        <Box sx={{ mb: 1, background: palette.bg, borderRadius: '10px', p: '10px 12px' }}>
          <Box sx={{ ...flexRow, flexWrap: 'wrap', rowGap: 1 }}>
            <Box component="span" sx={{ color: palette.text2, fontSize: 12.5, fontWeight: 600 }}>批量设置:</Box>
            <Box sx={taGroupSx}>
              <Box component="span" sx={taLabSx}>延迟&gt;</Box>
              <Input dense type="number" width={72} value={ta.delay} onChange={(v) => setTa({ ...ta, delay: v })} />
              <Box component="span" sx={taUnitSx}>ms</Box>
            </Box>
            <Box sx={taGroupSx}>
              <Box component="span" sx={taLabSx} title="相对该专线近24h基线的涨幅: 延迟 ≥ 基线×(1+涨幅/100) 即判异常。本地/低延迟专线按自身常态判定, 不受绝对阈值一刀切; 留空/0=只用绝对延迟阈值">较基线升&gt;</Box>
              <Input dense type="number" width={56} value={ta.rise} onChange={(v) => setTa({ ...ta, rise: v })} placeholder="关" />
              <Box component="span" sx={taUnitSx}>%</Box>
            </Box>
            <Box sx={taGroupSx}>
              <Box component="span" sx={taLabSx}>丢包&gt;</Box>
              <Input dense type="number" width={62} value={ta.loss} onChange={(v) => setTa({ ...ta, loss: v })} />
              <Box component="span" sx={taUnitSx}>%</Box>
            </Box>
            <Box sx={{ width: 1, height: 20, background: palette.border, mx: '2px' }} />
            <Box sx={taGroupSx}>
              <Box component="span" sx={taLabSx}>回看</Box>
              <Input dense type="number" width={60} value={secToMin(ta.sec)} onChange={(v) => setTa({ ...ta, sec: minToSec(v) })} />
              <Box component="span" sx={taUnitSx}>分</Box>
            </Box>
            <Box sx={taGroupSx}>
              <Box component="span" sx={taLabSx}>超标</Box>
              <Input dense type="number" width={56} value={ta.num} onChange={(v) => setTa({ ...ta, num: v })} />
              <Box component="span" sx={taUnitSx}>次</Box>
            </Box>
            <Link component="button" type="button" underline="none" onClick={() => setTaMore((v) => !v)} sx={{ fontSize: 12.5 }}>{taMore ? '更多 ▲' : '更多 ▾'}</Link>
            <Btn sm primary onClick={applyTa}>套用到已勾选 {onCount}</Btn>
            <Box component="span" sx={{ color: palette.text3, fontSize: 12, ml: 'auto' }}>已勾选 {onCount} / {allRows.length}</Box>
          </Box>
          {taMore && (
            <Box sx={{ ...flexRow, flexWrap: 'wrap', rowGap: 1, mt: 1, pt: 1, borderTop: `1px dashed ${palette.border}` }}>
              <Box component="span" sx={{ color: palette.text3, fontSize: 12 }}>高级(留空=不改):</Box>
              <Box sx={taGroupSx}><Box component="span" sx={taLabSx}>抖动&gt;</Box><Input dense type="number" width={62} value={ta.jitter} onChange={(v) => setTa({ ...ta, jitter: v })} placeholder="空" /><Box component="span" sx={taUnitSx}>ms</Box></Box>
              <Box sx={taGroupSx}><Box component="span" sx={taLabSx}>源IP</Box><Input dense isMono width={118} value={ta.src} onChange={(v) => setTa({ ...ta, src: v })} placeholder="默认路由" /></Box>
              <Box sx={taGroupSx}><Box component="span" sx={taLabSx}>探测间隔</Box><Input dense type="number" width={66} value={ta.pint} onChange={(v) => setTa({ ...ta, pint: v })} placeholder="默" /><Box component="span" sx={taUnitSx}>ms</Box></Box>
              <Box sx={taGroupSx}><Box component="span" sx={taLabSx}>包数</Box><Input dense type="number" width={56} value={ta.pcnt} onChange={(v) => setTa({ ...ta, pcnt: v })} placeholder="默" /></Box>
            </Box>
          )}
          <Box sx={{ fontSize: 12, color: palette.text3, mt: '7px' }}>{ruleSentence({ delay: ta.delay, rise: ta.rise, loss: ta.loss, jitter: taMore ? ta.jitter : '', sec: ta.sec, num: ta.num })}</Box>
        </Box>
        <Box sx={{ maxHeight: 360, overflowY: 'auto', border: `1px solid ${palette.border}`, borderRadius: '10px' }}>
          <Table sx={tableSx}>
            <TableHead>
              <TableRow>
                <TableCell sx={{ width: 56 }}>我监测它</TableCell><TableCell>目标节点</TableCell>
                <TableCell sx={{ width: 92 }} title="勾选后对方节点也会监测本节点, 形成互PING">互PING</TableCell>
                <TableCell sx={{ width: 108 }} title="窗口内平均延迟达到该值即记一个异常采样点">延迟 &gt; (ms)</TableCell>
                <TableCell sx={{ width: 108 }} title="窗口内丢包率达到该值即记一个异常采样点; 设 100 表示完全不通才算">丢包 &gt; (%)</TableCell>
                <TableCell sx={{ width: 230 }} title="判定窗口(回看最近多少分钟) + 触发次数(窗口内超标采样点累计达到几个才告警)">告警规则</TableCell>
                <TableCell sx={{ width: 76 }} title="抖动阈值 / 源IP / 链路探测参数等高级选项">高级</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {st.groups.length === 0 && (
                <TableRow><TableCell colSpan={7} sx={{ color: palette.text3, p: '14px !important' }}>暂无其他节点，请先添加</TableCell></TableRow>
              )}
              {st.groups.map((gr) => {
                const visRows = gr.rows.filter(vis);
                const gOn = gr.rows.filter((r) => r.on).length;
                return [
                  <TableRow key={'g|' + gr.group} sx={{ background: '#f8fafc', display: visRows.length ? undefined : 'none' }}>
                    <TableCell sx={{ textAlign: 'center' }}>
                      <Chk checked={gOn > 0 && gOn === gr.rows.length} title="勾选整组"
                        onChange={(on) => mapRows((r) => (r.g === gr.group && vis(r) ? { ...r, on } : null))} />
                    </TableCell>
                    <TableCell colSpan={6}><b style={{ fontSize: 12 }}>{gr.group}</b> <Box component="span" sx={{ color: palette.text3, fontSize: 11 }}>{gr.rows.length} 个节点</Box></TableCell>
                  </TableRow>,
                  ...gr.rows.map((r) => {
                    const sum = probeSummary(r);
                    const shown = vis(r);
                    const rerr = r.on ? ruleError(r.name, r.sec, r.num) : null;
                    const cap = maxOcc(r.sec);
                    const adv = r.rise || r.jitter || r.src || sum;
                    return [
                      <TableRow key={r.addr} sx={{ display: shown ? undefined : 'none', opacity: r.on ? 1 : 0.6 }}>
                        <TableCell sx={{ textAlign: 'center' }}><Chk checked={r.on} onChange={(on) => updRow(r.addr, { on })} /></TableCell>
                        <TableCell>
                          <b>{r.name}</b>{' '}
                          {r.probe && <><Badge tone="indigo" sx={{ fontSize: 10 }}>探测节点</Badge>{' '}</>}
                          <Box component="span" sx={{ color: palette.text3, fontFamily: mono, fontSize: 11 }}>{r.addr}</Box>
                        </TableCell>
                        <TableCell sx={{ textAlign: 'center' }}>
                          {r.mutual !== null
                            ? <Chk checked={r.mutual} onChange={(on) => updRow(r.addr, { mutual: on })} />
                            : <Box component="span" sx={{ color: palette.text3 }} title="对方是被测目标, 无法反向监测">—</Box>}
                        </TableCell>
                        <TableCell><Input dense type="number" value={r.delay} onChange={(v) => updRow(r.addr, { delay: v })} sx={cellIn} /></TableCell>
                        <TableCell><Input dense type="number" value={r.loss} onChange={(v) => updRow(r.addr, { loss: v })} sx={cellIn} /></TableCell>
                        <TableCell>
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' }}>
                            <Box component="span" sx={{ fontSize: 11.5, color: palette.text3 }}>回看</Box>
                            <Input dense type="number" width={52} value={secToMin(r.sec)} onChange={(v) => updRow(r.addr, { sec: minToSec(v) })} sx={ruleCellIn} />
                            <Box component="span" sx={{ fontSize: 11.5, color: palette.text3 }}>分·超</Box>
                            <Input dense type="number" width={48} value={r.num} onChange={(v) => updRow(r.addr, { num: v })} sx={ruleCellIn} />
                            <Box component="span" sx={{ fontSize: 11.5, color: palette.text3 }}>次</Box>
                            {rerr
                              ? <Box component="span" title={rerr} sx={{ color: palette.red, fontSize: 13, cursor: 'help' }}>⚠</Box>
                              : r.on && cap > 0 && <Box component="span" title={'窗口内最多 ' + cap + ' 个采样点'} sx={{ color: palette.text3, fontSize: 11 }}>/{cap}</Box>}
                          </Box>
                        </TableCell>
                        <TableCell sx={{ whiteSpace: 'nowrap' }}>
                          <Link component="button" type="button" underline="none" onClick={() => updRow(r.addr, { open: !r.open })} sx={{ fontSize: 13, verticalAlign: 'baseline', color: adv ? palette.primary : palette.text3 }}>
                            {adv ? '已设 ▾' : '默认 ▾'}
                          </Link>
                        </TableCell>
                      </TableRow>,
                      <TableRow key={'p|' + r.addr} sx={{ display: r.open ? undefined : 'none', background: '#f8fafc' }}>
                        <TableCell />
                        <TableCell colSpan={6} sx={{ p: '10px 12px !important' }}>
                          <Box sx={{ fontSize: 12, color: palette.text2, mb: '8px' }}>{ruleSentence(r)}</Box>
                          <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 16px', '& .MuiFormControl-root': { verticalAlign: 'middle' } }}>
                            <Box component="span" sx={{ color: palette.text3, fontSize: 12 }} title="相对该专线近24h基线的涨幅: 延迟 ≥ 基线×(1+涨幅/100) 即判异常; 留空/0=仅用绝对延迟阈值">较基线升&gt;
                              <Input dense type="number" width={64} value={r.rise} placeholder="关" onChange={(v) => updRow(r.addr, { rise: v })} sx={{ mx: '4px', '& .MuiOutlinedInput-input': { padding: '3px 8px' } }} />%</Box>
                            <Box component="span" sx={{ color: palette.text3, fontSize: 12 }}>抖动&gt;
                              <Input dense type="number" width={70} value={r.jitter} placeholder="不检查" onChange={(v) => updRow(r.addr, { jitter: v })} sx={{ mx: '4px', '& .MuiOutlinedInput-input': { padding: '3px 8px' } }} />ms</Box>
                            <Box component="span" sx={{ color: palette.text3, fontSize: 12 }}>源IP(双网口)
                              <Input dense isMono width={130} value={r.src} placeholder="默认路由" onChange={(v) => updRow(r.addr, { src: v })} sx={{ mx: '4px', '& .MuiOutlinedInput-input': { padding: '3px 8px' } }} /></Box>
                          </Box>
                          <Box sx={{ mt: '8px', pt: '8px', borderTop: `1px dashed ${palette.border}`, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 12px', '& .MuiFormControl-root': { verticalAlign: 'middle' } }}>
                            <Box component="span" sx={{ color: palette.text3, fontSize: 12, mr: '2px' }}>本链路探测参数(留空=全局默认):</Box>
                            间隔 <Input dense type="number" width={84} value={r.pint} placeholder={String(g.Pinginterval || 2500)} onChange={(v) => updRow(r.addr, { pint: v })} sx={{ '& .MuiOutlinedInput-input': { padding: '3px 8px' } }} /> ms
                            包数 <Input dense type="number" width={70} value={r.pcnt} placeholder={String(g.Pingcount || 20)} onChange={(v) => updRow(r.addr, { pcnt: v })} sx={{ '& .MuiOutlinedInput-input': { padding: '3px 8px' } }} />
                            超时 <Input dense type="number" width={84} value={r.ptimeout} placeholder={String(g.Pingtimeout || 3000)} onChange={(v) => updRow(r.addr, { ptimeout: v })} sx={{ '& .MuiOutlinedInput-input': { padding: '3px 8px' } }} /> ms
                            包大小 <Input dense type="number" width={76} value={r.psize} placeholder={String(g.Pingsize || 56)} onChange={(v) => updRow(r.addr, { psize: v })} sx={{ '& .MuiOutlinedInput-input': { padding: '3px 8px' } }} /> 字节
                          </Box>
                        </TableCell>
                      </TableRow>,
                    ];
                  }),
                ];
              })}
            </TableBody>
          </Table>
        </Box>
        <Box sx={plainSx}>
          勾选「我监测它」即让本节点监测该目标；点击分组行的复选框可整组勾选。「互PING」= 对方(也是探测节点)同时反向监测本节点，用默认阈值。<br />
          「告警规则」读作：<b>最近「回看」分钟内，延迟/丢包/抖动超标的采样点累计达到「超标」次，就告警</b>。采样每 {PROBE_CYCLE_SEC} 秒 1 个，所以窗口内最多 回看分钟×{Math.round(60 / PROBE_CYCLE_SEC)} 个采样点，「超标次数」不能超过这个上限（超了会提示 ⚠）。想调探测快慢，请展开「高级」改探测间隔。<br />
          <b>较基线升&gt;</b> 是专线动态阈值：延迟一旦超过该专线近 24 小时基线的设定涨幅即判异常，与绝对延迟阈值取「谁先触发算谁」。这样 15ms 的本地专线涨到 30ms 会立刻报警，而 180ms 的跨洋专线也不会因天生高延迟而误报；留空或 0 表示只用绝对延迟阈值。
        </Box>
      </Box>

      <Box sx={{ display: st.type === 'probe' ? 'none' : 'block' }}>
        <Box sx={{ ...flexRow, mb: 1 }}>
          <Box component="label" sx={sectionLabel}>哪些探测节点监测它</Box>
          <Spacer />
          <Btn sm onClick={() => set({ watchers: st.watchers.map((w) => ({ ...w, on: true })) })}>全选</Btn>
          <Btn sm onClick={() => set({ watchers: st.watchers.map((w) => ({ ...w, on: false })) })}>清空</Btn>
        </Box>
        <Box sx={{ maxHeight: 320, overflowY: 'auto', border: `1px solid ${palette.border}`, borderRadius: '10px', py: '6px' }}>
          <Table sx={tableSx}>
            <TableBody>
              {st.watchers.length === 0 && <TableRow><TableCell sx={{ color: palette.text3, p: '14px !important' }}>暂无探测节点</TableCell></TableRow>}
              {st.watchers.map((w) => (
                <TableRow key={w.addr}>
                  <TableCell sx={{ width: 40, textAlign: 'center' }}>
                    <Chk checked={w.on} onChange={(on) => set({ watchers: st.watchers.map((x) => (x.addr === w.addr ? { ...x, on } : x)) })} />
                  </TableCell>
                  <TableCell>
                    <b>{w.name}</b> <Badge tone="indigo" sx={{ fontSize: 10 }}>{w.group}</Badge>{' '}
                    <Box component="span" sx={{ color: palette.text3, fontFamily: mono, fontSize: 11 }}>{w.addr}</Box>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Box>
        <Box sx={plainSx}>
          在这里直接选择由哪些探测节点来监测本目标（新勾选的使用默认阈值：延迟 200ms、较基线 +80%、丢包 30%），不必再逐个编辑探测节点。
          需要一次添加多个目标？<Link component="button" type="button" underline="none" onClick={onGotoImport} sx={{ fontSize: 12, verticalAlign: 'baseline' }}>批量导入 CSV / JSON →</Link>
        </Box>
      </Box>
    </Modal>
  );
}
