/*
 * Ralp DJ conductor (service worker). Knows every deck (tab/frame with a track), decides when and how to mix:
 *   tempo match (with half/double time), harmonic key check (Camelot) + optional key shift, level match,
 *   transition style, downbeat-aligned start, and keeps the incoming deck phase-locked to the outgoing one.
 */
importScripts('dsp.js');
const DSP = self.RalpDSP;

const DEFAULTS = {
  autoMix: true,      // a new track starting in another tab mixes in instead of playing over
  autoNext: true,     // near the end of a track, mix into the next loaded tab
  style: 'auto',      // auto | blend | filter | echo | wash | brake | cut | fade
  beats: 32,          // transition length in beats (8 bars, a typical DJ blend)
  softStop: 'fade',   // pausing the live track: off | fade | tape (tape stop)
  trackFade: true,    // song changes inside one tab (playlists, autoplay): echo/wash out, fade the next in
  v: 2,
  keyMatch: true,     // shift the incoming track ±1-2 semitones when keys clash
  maxTempo: 0.08,     // largest tempo change allowed for beat-matching (8%)
  levelMatch: true,   // match loudness of the incoming track
  returnTempo: false, // after the mix, glide the new track back to its own tempo
  toasts: true,
};
let settings = { ...DEFAULTS }, startLat = {};
const ready = chrome.storage.local.get(['settings', 'startLat']).then((r) => { settings = { ...DEFAULTS, ...(r.settings || {}) }; if (!(settings.v >= 2)) { settings.beats = DEFAULTS.beats; settings.v = 2; } startLat = r.startLat || {}; });

const decks = new Map();   // id -> { id, tabId, frameId, port, st, seen, loadedAt }
const panels = new Set();
let masterId = null, nextId = null, mix = null, xfader = 0.5, slots = { A: null, B: null };
let autoNextDoneFor = null;
const now = () => performance.timeOrigin + performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

try { chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }); } catch { /* older Chrome */ }
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

// ------------------------------------------------------------------ world state shared with decks
function world() {
  const m = masterId && decks.get(masterId);
  return { masterId, masterPlaying: !!(m && m.st && m.st.playing), autoMix: settings.autoMix, softStop: settings.softStop, trackFade: settings.trackFade, mixing: !!mix };
}
let lastWorld = '';
function publishWorld() {
  const w = world(), s = JSON.stringify(w);
  if (s === lastWorld) return;
  lastWorld = s;
  chrome.storage.session.set({ world: w }).catch(() => {});
  for (const d of decks.values()) post(d, { type: 'world', world: w });
}
function post(d, m) { try { d && d.port && d.port.postMessage(m); } catch { /* port gone */ } }
const tell = (id, m) => post(decks.get(id), m);
function toast(id, text, ms) { if (settings.toasts) tell(id, { type: 'toast', text, ms }); }

// ------------------------------------------------------------------ deck ports
// listeners are attached synchronously (messages that arrive while settings load would be lost otherwise)
// and replayed once ready
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'panel') { ready.then(() => onPanel(port)); return; }
  if (port.name !== 'deck' || !port.sender || !port.sender.tab) return;
  const id = `${port.sender.tab.id}:${port.sender.frameId || 0}`;
  const d = { id, tabId: port.sender.tab.id, frameId: port.sender.frameId || 0, port, st: null, seen: now(), loadedAt: now(), pending: new Map() };
  const early = [];
  let isReady = false;
  port.onMessage.addListener((m) => { if (isReady) onDeck(d, m); else early.push(m); });
  port.onDisconnect.addListener(() => {
    for (const r of d.pending.values()) r({ ok: false, reason: 'tab gone' });
    d.pending.clear();
    if (decks.get(id) !== d) return;
    decks.delete(id);
    if (mix && (mix.inId === id || mix.outId === id)) abortMix('a tab closed', false, mix.outId === id ? 'in' : 'out');
    if (masterId === id) { masterId = null; publishWorld(); }
    if (nextId === id) nextId = null;
    saveState(); pushPanels(true);
  });
  ready.then(() => {
    const old = decks.get(id);
    if (old && old !== d) { for (const r of old.pending.values()) r({ ok: false, reason: 'reconnected' }); }
    decks.set(id, d);
    post(d, { type: 'id', id, world: world() });
    isReady = true; for (const m of early.splice(0)) onDeck(d, m);
  });
});
// small bits of state that must survive the service worker sleeping
function saveState() { chrome.storage.session.set({ conductor: { masterId, nextId, xfader, autoNextDoneFor } }).catch(() => {}); }
const restored = chrome.storage.session.get('conductor').then((r) => {
  const c = r.conductor; if (!c) return;
  masterId = c.masterId; nextId = c.nextId; xfader = c.xfader != null ? c.xfader : 0.5; autoNextDoneFor = c.autoNextDoneFor;
}).catch(() => {});
// after a restart, ask every tab's deck to check in (paused decks would otherwise stay unknown)
ready.then(() => restored).then(() => chrome.tabs.query({})).then((tabs) => {
  for (const t of tabs) if (t.id != null && /^https?:|^file:/.test(t.url || '')) chrome.tabs.sendMessage(t.id, { type: 'ralp-ping' }).catch(() => {});
}).catch(() => {});

function onDeck(d, m) {
  d.seen = now();
  switch (m.type) {
    case 'hello': break;
    case 'status': {
      const wave = m.wave; delete m.wave;
      d.st = m;
      if (wave && wave.length) for (const p of panels) try { p.postMessage({ type: 'wave', id: d.id, wave, grid: m.grid }); } catch { /* */ }
      if (d.id === masterId) onMasterStatus(d);
      if (mix && mix.sync && mix.phase !== 'scan' && d.id === mix.outId && m.grid && m.grid.conf > 0.3) tell(mix.inId, { type: 'follow', grid: m.grid });
      if (d.id === masterId || (mix && d.id === mix.inId)) publishWorld();
      pushPanels();
      break;
    }
    case 'play': onPlay(d, m); break;
    case 'pause': case 'ended': onStop(d, m); break;
    case 'loadedmetadata': d.loadedAt = now(); if (d.id === masterId) autoNextDoneFor = null; pushPanels(true); break;
    case 'scanResult': { const r = d.pending.get(m.reqId); if (r) { d.pending.delete(m.reqId); r(m); } break; }
    case 'startErr': // learn how long play() takes to be heard on this machine (per site)
      if (mix && d.id === mix.inId) {
        const host = d.st && d.st.host || '*';
        startLat[host] = clamp((startLat[host] != null ? startLat[host] : 40) + m.ms * 0.7, 0, 300);
        chrome.storage.local.set({ startLat });
      }
      break;
    case 'startFailed': if (mix && d.id === mix.inId) abortMix(m.reason || 'the new track could not start'); break;
    case 'waitingAd': if (mix && d.id === mix.inId) { mix.waitingAd = true; pushPanels(true); } break;
    case 'error': console.warn('[Ralp DJ]', d.id, m.msg); break;
  }
}

function request(id, msg, timeoutMs) {
  const d = decks.get(id); if (!d) return Promise.resolve({ ok: false, reason: 'tab gone' });
  const reqId = Math.random().toString(36).slice(2);
  return new Promise((res) => {
    d.pending.set(reqId, res);
    post(d, { ...msg, reqId });
    setTimeout(() => { if (d.pending.has(reqId)) { d.pending.delete(reqId); res({ ok: false, reason: 'timed out' }); } }, timeoutMs);
  });
}

// ------------------------------------------------------------------ who plays
function setMaster(id) {
  masterId = id; autoNextDoneFor = null; saveState();
  if (nextId === id) nextId = null;
  assignSlot(id);
  tell(id, { type: 'role', role: 'master' });
  publishWorld(); pushPanels(true);
}

function onPlay(d, m) {
  if (mix && (d.id === mix.inId || d.id === mix.outId)) return; // our own scan / start
  const master = masterId && decks.get(masterId);
  const masterLive = master && master.id !== d.id && master.st && master.st.playing;
  if (d.id === masterId || !masterLive) { setMaster(d.id); return; }
  if (!settings.autoMix) { tell(d.id, { type: 'role', role: 'solo' }); assignSlot(d.id); pushPanels(true); return; }
  if (mix) abortMix('a newer track started', true, 'in');
  startMix(masterId, d.id, 'play');
}

function onStop(d, m) {
  if (mix && !mix.ending) {
    if (d.id === mix.inId && mix.phase === 'mixing' && m.type === 'pause' && !mix.expectPauseIn) abortMix('you paused the new track');
    else if (d.id === mix.outId && mix.phase === 'mixing' && m.type === 'pause') abortMix('you paused the old track', true, 'in');
  }
  if (d.id === masterId) publishWorld();
  pushPanels(true);
}

function assignSlot(id) {
  if (slots.A === id || slots.B === id) return;
  const busy = (x) => x && decks.has(x) && (x === masterId || (mix && (x === mix.inId || x === mix.outId)));
  if (!busy(slots.A)) slots.A = id; else if (!busy(slots.B)) slots.B = id; else slots.B = id;
  applyXfader();
}

// ------------------------------------------------------------------ the mix
function candidates() {
  return [...decks.values()].filter((d) => d.id !== masterId && d.st && d.st.duration > 20 && !d.st.playing && !d.st.ended && !d.st.ad)
    .sort((a, b) => b.loadedAt - a.loadedAt);
}

function planMix(A, scan) {
  const Ag = A.grid, out = { sync: false, rate: 1, semis: 0, style: 'fade', beats: settings.beats, notes: [] };
  const aBeat = Ag && Ag.conf >= 0.35;
  const bBeat = scan && scan.ok && scan.conf >= 0.35;
  // tempo: pick half/normal/double time, whichever needs the smallest change
  if (aBeat && bBeat) {
    let best = null;
    for (const mlt of [1, 2, 0.5]) { const r = (Ag.heardBpm * mlt) / scan.bpm; if (!best || Math.abs(r - 1) < Math.abs(best.r - 1)) best = { r, mlt }; }
    out.tempoChange = best.r - 1;
    if (Math.abs(best.r - 1) <= settings.maxTempo) { out.sync = true; out.rate = best.r; if (best.mlt !== 1) out.notes.push(best.mlt === 2 ? 'double-time match' : 'half-time match'); }
    else out.notes.push(`tempos too far apart (${Math.round(Ag.heardBpm)} vs ${Math.round(scan.bpm)} BPM)`);
  } else out.notes.push(!aBeat ? 'no steady beat in the playing track' : 'no steady beat in the new track');
  // key: Camelot rules; relative major/minor (e.g. C minor & E♭ major) mixes as is
  const ka = A.heardKey, kb = scan && scan.key;
  out.compat = DSP.compat(ka, kb);
  if (ka && kb && settings.keyMatch && out.compat.kind === 'clash' && scan.canShift !== false) {
    const fix = DSP.bestShift(ka, kb, 2);
    if (fix.semis) { out.semis = fix.semis; out.compat = fix.result; out.notes.push(`key shifted ${fix.semis > 0 ? '+' : ''}${fix.semis} → ${fix.key.camelot}`); }
  }
  const harmonic = out.compat.kind !== 'clash';
  // style
  let s = settings.style;
  // auto, like a DJ: in sync -> EQ blend (or a filter sweep to hide a key clash); out of sync -> echo out on the
  // beat; no steady beat to work with (ballads, ambient) -> reverb wash
  if (s === 'auto') s = out.sync ? (harmonic ? 'blend' : 'filter') : (aBeat ? 'echo' : 'wash');
  if (!out.sync && (s === 'blend' || s === 'filter')) s = aBeat ? 'echo' : 'wash';
  if ((s === 'echo' || s === 'brake' || s === 'cut') && !aBeat) s = 'wash';
  out.style = s;
  out.beatMs = aBeat ? Ag.periodMs : 1000;
  if (s === 'fade' || (s === 'wash' && !aBeat)) { out.beats = s === 'wash' ? 9 : 8; out.beatMs = 1000; }
  if (s === 'wash' && aBeat) out.beats = 16;
  if (s === 'echo') out.beats = 12;
  if (s === 'cut') out.beats = 1;
  if (s === 'brake') out.beats = 4;
  // level match
  if (settings.levelMatch && A.loudDb != null && scan && scan.loudDb != null) out.trimDb = clamp(A.loudDb + (A.trimDb || 0) - scan.loudDb, -6, 6);
  return out;
}

async function startMix(outId, inId, trigger) {
  const my = { outId, inId, phase: 'scan', trigger, timers: [], aborted: false, startedAt: now() };
  mix = my; nextId = inId; assignSlot(inId); assignSlot(outId); publishWorld();
  tell(inId, { type: 'role', role: 'in' });
  toast(inId, 'Reading the beat and key…', 0);
  pushPanels(true);
  const scan = await request(inId, { type: 'scan' }, 260000);
  if (my.aborted || mix !== my) return;
  const Ad = decks.get(outId), Bd = decks.get(inId);
  if (!Bd) return abortMix('the new tab is gone');
  scan.canShift = Bd.st ? Bd.st.canShift : false;
  my.scan = scan;
  // playing track stopped meanwhile: just start the new one
  if (!Ad || !Ad.st || !Ad.st.playing) {
    mix = null; publishWorld(); setMaster(inId);
    tell(inId, { type: 'transport', action: 'play' });
    return;
  }
  const A = Ad.st;
  const plan = planMix(A, scan);
  my.plan = plan; my.sync = plan.sync;
  // when: next downbeat of the playing track, far enough ahead for the new tab to seek and buffer
  const lead = 2200;
  let start = now() + lead;
  if (trigger === 'end' && isFinite(A.duration)) {
    const total = plan.beats * plan.beatMs + (plan.style === 'echo' ? 0 : 0);
    const endEpoch = now() + ((A.duration - A.time) / (A.rate || 1)) * 1000;
    start = Math.max(start, endEpoch - total - 8000);
  }
  if (plan.style !== 'fade' && A.grid) {
    const bar = 4 * A.grid.periodMs, db = A.grid.downbeatConf > 0.3 ? A.grid.downbeatEpoch : A.grid.downbeatEpoch;
    start = db + Math.ceil((start - db) / bar) * bar;
  }
  my.startEpoch = start;
  const inEpoch = plan.style === 'echo' ? start + 4 * plan.beatMs : start;
  const total = plan.style === 'echo' ? 12 * plan.beatMs : plan.beats * plan.beatMs;
  my.endEpoch = start + total;
  my.phase = 'scheduled';
  const bpmTxt = scan.bpm ? `${scan.bpm.toFixed(1)} BPM` : 'no beat';
  const keyTxt = scan.key ? `${scan.key.short} (${scan.key.camelot})` : 'key ?';
  toast(inId, `${bpmTxt} · ${keyTxt} · ${plan.compat.label}. ${styleName(plan.style)} in ${Math.max(1, Math.round((start - now()) / 1000))} s`, 6000);
  const host = Bd.st && Bd.st.host || '*';
  tell(inId, { type: 'startAt', epoch: inEpoch, mediaTime: scan.mixIn || 0, rate: plan.rate, semis: plan.semis, trimDb: plan.trimDb, style: plan.style, startLatencyMs: startLat[host] });
  const common = { type: 'automate', startEpoch: start, beatMs: plan.beatMs, beats: plan.beats, style: plan.style };
  tell(outId, { ...common, dir: 'out' });
  tell(inId, { ...common, dir: 'in' });
  if (plan.sync && A.grid) tell(inId, { type: 'follow', grid: A.grid, reset: true });
  my.timers.push(setTimeout(() => { if (mix === my) { my.phase = 'mixing'; pushPanels(true); } }, Math.max(0, inEpoch - now())));
  my.timers.push(setTimeout(() => finishMix(my), Math.max(0, my.endEpoch - now() + 250)));
  pushPanels(true);
}

function finishMix(my) {
  if (mix !== my || my.aborted) return;
  const B = decks.get(my.inId);
  if (!B || !B.st || !B.st.playing) return abortMix('the new track did not start', false, 'out');
  my.ending = true;
  tell(my.outId, { type: 'finishOut' });
  tell(my.inId, { type: 'unfollow' });
  mix = null; publishWorld();
  setMaster(my.inId);
  if (settings.returnTempo && my.plan && my.plan.rate !== 1) tell(my.inId, { type: 'glide', rate: 1, seconds: 30 });
  const p = my.plan, s = my.scan;
  toast(my.inId, `Mixed in${s && s.bpm ? ` at ${(s.bpm * (p.rate || 1)).toFixed(1)} BPM` : ''}${p.semis ? `, key ${p.semis > 0 ? '+' : ''}${p.semis}` : ''}.`, 3000);
  pushPanels(true);
}

// keep: which track stays when a mix stops early. 'out' (default) goes back to the playing track; 'in' (the new
// track already audible and the old one gone or replaced) finishes the change quickly instead.
function abortMix(reason, quiet, keep) {
  const my = mix; if (!my) return;
  my.aborted = true; my.timers.forEach(clearTimeout); mix = null;
  const inLive = decks.has(my.inId) && my.phase === 'mixing';
  if (keep === 'in' && inLive) {
    tell(my.inId, { type: 'unfollow' }); tell(my.inId, { type: 'settle' });
    if (decks.has(my.outId)) tell(my.outId, { type: 'fadeOutPause', sec: 1.2 });
    setMaster(my.inId);
  } else {
    if (decks.has(my.outId)) tell(my.outId, { type: 'settle' });
    tell(my.inId, { type: 'abortIn', fade: my.phase === 'mixing' });
    if (keep === 'in' && !decks.has(my.outId)) masterId = null;
  }
  publishWorld();
  if (!quiet) toast(keep === 'in' && inLive ? my.inId : my.outId, `Mix stopped: ${reason}.`, 3000);
  saveState(); pushPanels(true);
}

function styleName(s) { return { blend: 'EQ blend', filter: 'Filter sweep', echo: 'Echo out', wash: 'Reverb wash', brake: 'Tape stop', cut: 'Cut', fade: 'Fade' }[s] || s; }

function onMasterStatus(d) {
  const st = d.st;
  if (!settings.autoNext || mix || !st.playing || !isFinite(st.duration) || st.duration < 90) return;
  const left = (st.duration - st.time) / (st.rate || 1);
  const tag = `${d.id}|${st.url}|${Math.round(st.duration)}`;
  if (left < 55 && left > 15 && autoNextDoneFor !== tag) {
    const c = nextId && decks.has(nextId) && !decks.get(nextId).st?.playing ? decks.get(nextId) : candidates()[0];
    if (!c) return;
    autoNextDoneFor = tag;
    startMix(d.id, c.id, 'end');
  }
}

// ------------------------------------------------------------------ manual controls
function mixNow(inId) {
  if (mix) return;
  const target = inId || (nextId && decks.has(nextId) ? nextId : (candidates()[0] || {}).id);
  const m = masterId && decks.get(masterId);
  if (!target) return notifyPanels('Open another tab with a song (and pause it) to mix into it.');
  if (!m || !m.st || !m.st.playing) { setMaster(target); tell(target, { type: 'transport', action: 'play' }); return; }
  startMix(masterId, target, 'manual');
}

function applyXfader() {
  const c = xfader;
  const gA = c <= 0.5 ? 1 : Math.cos((c - 0.5) * Math.PI);
  const gB = c >= 0.5 ? 1 : Math.cos((0.5 - c) * Math.PI);
  if (slots.A) tell(slots.A, { type: 'user', key: 'xf', value: gA });
  if (slots.B) tell(slots.B, { type: 'user', key: 'xf', value: gB });
}

// ------------------------------------------------------------------ side panel
function snapshot() {
  const list = [...decks.values()].filter((d) => d.st).map((d) => ({ id: d.id, tabId: d.tabId, ...d.st }));
  return {
    type: 'state', decks: list, masterId, nextId, slots, xfader, settings,
    mix: mix && { outId: mix.outId, inId: mix.inId, phase: mix.phase, startEpoch: mix.startEpoch, endEpoch: mix.endEpoch, plan: mix.plan, scan: mix.scan && { bpm: mix.scan.bpm, key: mix.scan.key, conf: mix.scan.conf } },
    candidates: candidates().map((d) => d.id), now: now(),
  };
}
let lastPush = 0, pushTimer = null;
function pushPanels(force) {
  if (!panels.size) return;
  const go = () => { lastPush = now(); pushTimer = null; const s = snapshot(); for (const p of panels) try { p.postMessage(s); } catch { /* */ } };
  if (force || now() - lastPush > 180) { clearTimeout(pushTimer); go(); }
  else if (!pushTimer) pushTimer = setTimeout(go, 180);
}
function notifyPanels(text) { for (const p of panels) try { p.postMessage({ type: 'notice', text }); } catch { /* */ } }

function onPanel(port) {
  panels.add(port);
  port.onDisconnect.addListener(() => panels.delete(port));
  port.onMessage.addListener(async (m) => {
    switch (m.type) {
      case 'settings': settings = { ...settings, ...m.patch }; await chrome.storage.local.set({ settings }); publishWorld(); break;
      case 'mixNow': mixNow(m.id); break;
      case 'abort': abortMix('stopped from the console'); break;
      case 'setNext': nextId = m.id; assignSlot(m.id); saveState(); break;
      case 'deck': tell(m.id, m.cmd); break;
      case 'xfader': xfader = clamp(m.value, 0, 1); applyXfader(); saveState(); break;
      case 'focus': { const d = decks.get(m.id); if (d) { chrome.tabs.update(d.tabId, { active: true }); chrome.tabs.get(d.tabId).then((t) => chrome.windows.update(t.windowId, { focused: true })).catch(() => {}); } break; }
      case 'sync': {
        // manual SYNC button: match this deck to the master's tempo and lock its beat
        const me = decks.get(m.id), ms = masterId && decks.get(masterId);
        if (!me || !ms || me.id === masterId || !ms.st?.grid || !me.st?.grid) return notifyPanels('Both decks need a steady beat to sync.');
        let best = null;
        for (const mlt of [1, 2, 0.5]) { const r = (ms.st.grid.heardBpm * mlt) / me.st.grid.trackBpm; if (!best || Math.abs(r - 1) < Math.abs(best - 1)) best = r; }
        tell(me.id, { type: 'rate', rate: best });
        tell(me.id, { type: 'follow', grid: ms.st.grid, reset: true });
        break;
      }
      case 'unsync': tell(m.id, { type: 'unfollow' }); break;
    }
    pushPanels(true);
  });
  port.postMessage(snapshot());
}

chrome.commands?.onCommand.addListener(async (cmd) => {
  await ready;
  if (cmd === 'mix-now') mixNow();
  if (cmd === 'toggle-automix') {
    settings.autoMix = !settings.autoMix; await chrome.storage.local.set({ settings }); publishWorld(); pushPanels(true);
    if (masterId) toast(masterId, `Auto-mix ${settings.autoMix ? 'on' : 'off'}`, 2000);
  }
});

// re-attach decks after the service worker restarts
chrome.runtime.onStartup?.addListener(() => {});
