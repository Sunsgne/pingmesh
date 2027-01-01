import { useCallback, useEffect, useRef, useState } from 'react';
import { getJSON, loadPref, savePref } from '../api';

const PREF = 'sp-alarm';          // { on, volume }
const SEEN = 'sp-alarm-seen';     // 已响过的事件, 多个标签页共用, 避免同一事件各响一遍
const SILENCED = 'sp-alarm-off';  // 用户选择「这次不再响」的事件
const LAST = 'sp-alarm-last';     // 上次响铃时刻
const POLL_MS = 15000;
const REPEAT_MS = 60000;
const BUILTIN = '/alert-soft.wav'; // 配置默认值, 表示使用内置合成音
export const VOLUMES = [{ v: 0.25, label: '低' }, { v: 0.5, label: '中' }, { v: 0.95, label: '高' }];

// [频率 Hz, 起始秒, 时长秒]。报警上行两遍, 一般级别一遍, 恢复下行且更轻
const TUNES = {
  critical: { gain: 1, notes: [[784, 0, 0.22], [988, 0.16, 0.22], [1319, 0.32, 0.5], [784, 0.95, 0.22], [988, 1.11, 0.22], [1319, 1.27, 0.7]] },
  warning: { gain: 0.8, notes: [[784, 0, 0.25], [1047, 0.2, 0.6]] },
  recover: { gain: 0.5, notes: [[1047, 0, 0.3], [784, 0.2, 0.7]] },
};

let ctx = null;

function audioContext() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!ctx && AC) ctx = new AC();
  return ctx;
}

function synth(ac, tune, volume) {
  const { gain, notes } = TUNES[tune];
  const master = ac.createGain();
  master.gain.value = gain * volume * 0.9;
  master.connect(ac.destination);
  const t0 = ac.currentTime + 0.03;
  notes.forEach(([freq, at, len]) => {
    // 基音加一点泛音, 比纯正弦更容易在嘈杂环境里听见, 又不刺耳
    [[1, 1], [2, 0.28], [3, 0.1]].forEach(([mul, amp]) => {
      const osc = ac.createOscillator();
      const env = ac.createGain();
      osc.frequency.value = freq * mul;
      env.gain.setValueAtTime(0.0001, t0 + at);
      env.gain.exponentialRampToValueAtTime(amp, t0 + at + 0.012);
      env.gain.exponentialRampToValueAtTime(0.0001, t0 + at + len);
      osc.connect(env).connect(master);
      osc.start(t0 + at);
      osc.stop(t0 + at + len + 0.05);
    });
  });
}

function play(tune, volume, file) {
  if (file && file !== BUILTIN && tune !== 'recover') {
    const a = new Audio(file);
    a.volume = volume;
    a.play().catch(() => {});
    return;
  }
  const ac = audioContext();
  if (ac && ac.state === 'running') synth(ac, tune, volume);
}

// 全网屏蔽的目标可以是节点 IP, 也可以是「源IP|目标IP」
function isMuted(ev, targets) {
  const left = (ev.members || []).filter((m) => !m.resolved);
  return left.length > 0 && left.every((m) => targets.has(m.key) || targets.has(String(m.key).split('|')[1]));
}

/** 全站报警音: 跟随报警事件, 与通知同源; 已确认、已屏蔽、总开关关闭时不响 */
export function useAlarm(config) {
  const [pref, setPref] = useState(() => ({ on: true, volume: 0.5, ...loadPref(PREF, {}) }));
  const [active, setActive] = useState([]); // 会响铃的未恢复事件
  const [blocked, setBlocked] = useState(true);
  const live = useRef({});
  const file = (config.Topology || {}).Tsound;
  const paused = !!(config.Base && config.Base.Alertenabled === -1);
  live.current = { pref, file, paused };
  const leader = useRef(false); // 同时开多个标签页时, 只由一个能出声的标签页负责响铃
  const tickRef = useRef(() => {});

  const refreshBlocked = useCallback(() => {
    const ac = audioContext();
    setBlocked(!!ac && ac.state !== 'running');
  }, []);

  // 浏览器要求先有一次点击或按键才允许出声
  useEffect(() => {
    refreshBlocked();
    const unlock = () => {
      const ac = audioContext();
      if (!ac || ac.state === 'running') return;
      ac.resume().then(refreshBlocked).catch(() => {});
    };
    const names = ['click', 'keydown', 'touchend'];
    names.forEach((n) => document.addEventListener(n, unlock));
    return () => names.forEach((n) => document.removeEventListener(n, unlock));
  }, [refreshBlocked]);

  // 已放行声音的标签页排队取锁, 持有到关闭; 拿到后立即检查一次, 补响放行之前的报警
  useEffect(() => {
    if (blocked || !pref.on) return undefined;
    const lead = () => { leader.current = true; tickRef.current(); };
    if (!navigator.locks) { lead(); return () => { leader.current = false; }; }
    const ctrl = new AbortController();
    let release = () => {};
    navigator.locks.request('pm-alarm', { signal: ctrl.signal }, () => {
      if (ctrl.signal.aborted) return undefined;
      lead();
      return new Promise((done) => { release = done; });
    }).catch(() => {});
    return () => { leader.current = false; ctrl.abort(); release(); };
  }, [blocked, pref.on]);

  useEffect(() => {
    let alive = true;
    let wasOpen = null;
    const tick = async () => {
      let events; let mutes = [];
      try {
        events = (await getJSON('/api/alertevents.json', { timeout: 10000 })).events || [];
        if (events.some((e) => e.open)) mutes = (await getJSON('/api/globalmute.json?action=list', { timeout: 10000 })).mutes || [];
      } catch (e) { return; }
      if (!alive) return;
      const targets = new Set(mutes.map((m) => m.target));
      const silenced = new Set(loadPref(SILENCED, []));
      const ringing = events.filter((e) => e.open && !e.acked && !silenced.has(e.id) && !isMuted(e, targets));
      setActive(ringing);
      const open = new Set(events.filter((e) => e.open).map((e) => e.id));
      const recovered = wasOpen && [...wasOpen].some((id) => !open.has(id));
      wasOpen = open;

      const { pref: p, file: f, paused: off } = live.current;
      refreshBlocked();
      if (!p.on || off || !leader.current) return;
      const seen = loadPref(SEEN, []);
      const fresh = ringing.filter((e) => !seen.includes(e.id));
      const critical = (list) => list.some((e) => e.severity !== 'warning');
      const due = critical(ringing) && Date.now() - Number(loadPref(LAST, 0)) >= REPEAT_MS - 2000;
      if (fresh.length || due) {
        savePref(SEEN, [...fresh.map((e) => e.id), ...seen].slice(0, 200));
        savePref(LAST, Date.now());
        play(critical(fresh.length ? fresh : ringing) ? 'critical' : 'warning', p.volume, f);
      } else if (recovered) play('recover', p.volume, f);
    };
    tickRef.current = tick;
    tick();
    const t = setInterval(tick, POLL_MS);
    return () => { alive = false; clearInterval(t); };
  }, [refreshBlocked]);

  const update = (patch) => setPref((p) => { const n = { ...p, ...patch }; savePref(PREF, n); return n; });
  return {
    ...pref, active, blocked, paused, update,
    test: (tune) => play(tune, live.current.pref.volume, file),
    silence: () => { savePref(SILENCED, [...active.map((e) => e.id), ...loadPref(SILENCED, [])].slice(0, 200)); setActive([]); },
  };
}
