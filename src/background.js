/*
 * Ralp DJ conductor (service worker). Knows every deck (tab/frame with a track), decides when and how to mix:
 *   tempo match (with half/double time), harmonic key check (Camelot) + optional key shift, level match,
 *   transition style, downbeat-aligned start, and keeps the incoming deck phase-locked to the outgoing one.
 */
importScripts('dsp.js');
const DSP = self.RalpDSP;

const DEFAULTS = {
  enabled: true,      // the power button: off = leave every tab alone
  autoMix: true,      // a new track starting in another tab mixes in instead of playing over
  autoNext: true,     // near the end of a track, mix into the next loaded tab
  style: 'auto',      // auto | drop | blend | filter | echo | wash | brake | cut | fade
  prep: true,         // read queued songs ahead of time (muted, 8x): drops, intro, outro
  smartNext: true,    // pick the next song by key, tempo and energy
  together: true,     // a second song started by hand plays WITH the first one, beat-locked (nothing gets paused)
  mashupVocals: 'b',  // mashup: 'b' = new song's vocals over the playing beat, 'a' = the other way, 'both'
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
const ignoredTabs = new Set(); // tabs the user told Ralp DJ to leave alone (this browser session)
const ignoredReady = chrome.storage.session.get('ignoredTabs').then((r) => { for (const t of r.ignoredTabs || []) ignoredTabs.add(t); }).catch(() => {});
const saveIgnored = () => chrome.storage.session.set({ ignoredTabs: [...ignoredTabs] }).catch(() => {});
const skipped = (d) => !d || d.ignored || (d.st && d.st.shortForm);
// what we know about songs (by URL): beat grid, key, loudness, intro/drops/outro. Survives restarts.
let known = {};
const knownReady = chrome.storage.local.get('known').then((r) => { known = r.known || {}; }).catch(() => {});
function trackKey(url) {
  try {
    const u = new URL(url);
    const v = u.searchParams.get('v'); if (v) return `${u.hostname.replace(/^(www|m|music)\./, '')}/v/${v}`;
    for (const k of ['t', 'start', 'time_continue', 'si', 'feature', 'pp']) u.searchParams.delete(k);
    return u.hostname + u.pathname + (u.search || '');
  } catch { return url; }
}
function knownFor(d) {
  const st = d && d.st; if (!st || !st.url) return null;
  const k = known[trackKey(st.url)];
  if (!k || (isFinite(st.duration) && Math.abs((k.duration || 0) - st.duration) > 2)) return null;
  if (k.title && st.title && k.title !== st.title) return null; // a playlist page playing another song on the same URL
  return k;
}
let saveKnownTimer = null;
function remember(d, r) {
  if (!d || !d.st || !r || !r.ok || !r.gridMedia) return;
  const key = trackKey(d.st.url);
  known[key] = { title: d.st.title || null, bpm: r.bpm, conf: r.conf, key: r.key, gridMedia: r.gridMedia, mixIn: r.mixIn, loudDb: r.loudDb, duration: r.duration, structure: r.structure || (known[key] && known[key].structure) || null, at: Date.now() };
  const keys = Object.keys(known); if (keys.length > 300) { keys.sort((a, b) => known[a].at - known[b].at); for (const x of keys.slice(0, keys.length - 300)) delete known[x]; }
  clearTimeout(saveKnownTimer); saveKnownTimer = setTimeout(() => chrome.storage.local.set({ known }).catch(() => {}), 1500);
}
const now = () => performance.timeOrigin + performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

try { chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }); } catch { /* older Chrome */ }
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

// ------------------------------------------------------------------ world state shared with decks
function world() {
  const m = masterId && decks.get(masterId);
  return { enabled: settings.enabled !== false, masterId, masterPlaying: !!(m && m.st && m.st.playing), autoMix: settings.autoMix, softStop: settings.softStop, trackFade: settings.trackFade, mixing: !!mix };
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
  Promise.all([ready, ignoredReady, knownReady]).then(() => {
    const old = decks.get(id);
    if (old && old !== d) { for (const r of old.pending.values()) r({ ok: false, reason: 'reconnected' }); }
    decks.set(id, d);
    d.ignored = ignoredTabs.has(d.tabId);
    post(d, { type: 'id', id, world: world(), ignored: d.ignored });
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
      const prevUrl = d.st && d.st.url; d.st = m;
      // a deck still mid-transition with no mix here (the service worker restarted): put it back to normal
      // (only on a deck's first report to this worker: later ones can be stale messages from a mix that just ended)
      if (!d.roleChecked && (d.roleChecked = true) && (m.role === 'in' || m.role === 'out') && (!mix || (mix.inId !== d.id && mix.outId !== d.id))) post(d, { type: m.playing && m.role === 'out' ? 'settleOut' : 'abortIn' });
      // the page moved on to another song inside a tab that is mixing: that plan is for a different song
      if (mix && prevUrl && m.url !== prevUrl && (d.id === mix.inId || d.id === mix.outId) && mix.phase !== 'scan') abortMix('the song in that tab changed', false, d.id === mix.outId ? 'in' : 'out');
      if (wave && wave.length) for (const p of panels) try { p.postMessage({ type: 'wave', id: d.id, wave, grid: m.grid }); } catch { /* */ }
      if (d.id === masterId) onMasterStatus(d);
      if (mix && mix.sync && !mix.unlocked && mix.phase !== 'scan' && d.id === mix.outId && m.grid && m.grid.conf > 0.3) tell(mix.inId, { type: 'follow', grid: m.grid });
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
let lastMixEnd = 0;
function setMaster(id) {
  const md = decks.get(id); if (md && md.st) md.playedUrl = md.st.url; // a song that already played is not read ahead
  lastMixEnd = now();
  masterId = id; autoNextDoneFor = null; saveState();
  if (nextId === id) nextId = null;
  assignSlot(id);
  tell(id, { type: 'role', role: 'master' });
  publishWorld(); pushPanels(true);
}

function onPlay(d, m) {
  if (mix && (d.id === mix.inId || d.id === mix.outId)) return; // our own scan / start
  if (settings.enabled === false || skipped(d)) { pushPanels(true); return; }
  const master = masterId && decks.get(masterId);
  const masterLive = master && master.id !== d.id && master.st && master.st.playing;
  if (d.id === masterId || !masterLive) { setMaster(d.id); return; }
  if (d.loose && d.loose === (d.st && d.st.url)) { assignSlot(d.id); pushPanels(true); return; } // already playing alongside, unlocked
  if (!settings.autoMix) { tell(d.id, { type: 'role', role: 'solo' }); assignSlot(d.id); pushPanels(true); return; }
  if (mix && mix.trigger === 'together') { tell(d.id, { type: 'role', role: 'solo' }); assignSlot(d.id); pushPanels(true); return; } // a third song: leave it alone
  if (mix) abortMix('a newer track started', true, 'in');
  startMix(masterId, d.id, settings.together ? 'together' : 'play');
}

function onStop(d, m) {
  if (mix && !mix.ending) {
    const live = mix.phase === 'mixing' || mix.phase === 'mashup' || mix.phase === 'ending-mashup';
    if (d.id === mix.inId && live && !mix.expectPauseIn) abortMix(m.type === 'ended' ? 'the new song ended' : 'you paused the new track', m.type === 'ended', 'out');
    else if (d.id === mix.outId && live) abortMix('the old track stopped', true, 'in');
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
const mixable = (d) => d && d.id !== masterId && !skipped(d) && d.st && d.st.duration > 20 && (!d.st.playing || d.st.scanning) && !d.st.ended && !d.st.ad;
function candidates() {
  return [...decks.values()].filter((d) => mixable(d) && !(mix && d.id === mix.inId)).sort((a, b) => b.loadedAt - a.loadedAt);
}
// like a DJ picking the next record: compatible key, close tempo, then the most recently opened
function pickNext() {
  if (nextId && mixable(decks.get(nextId))) return decks.get(nextId);
  const c = candidates(); if (!c.length) return null;
  const m = masterId && decks.get(masterId), A = m && m.st;
  if (!settings.smartNext || !A || !A.grid) return c[0];
  let best = null;
  c.forEach((d, i) => {
    const k = knownFor(d); let s = 0.1 * (1 - i / c.length);
    if (k) {
      s += 0.5 * Math.max(0.15, DSP.compat(A.heardKey, k.key).score);
      if (k.bpm && A.grid.heardBpm) { let r = 9; for (const mlt of [1, 2, 0.5]) r = Math.min(r, Math.abs((A.grid.heardBpm * mlt) / k.bpm - 1)); s += 0.4 * Math.max(0, 1 - r / settings.maxTempo); }
    } else s += 0.3;
    if (!best || s > best.s) best = { d, s };
  });
  return best.d;
}

// A's media time -> wall clock (ms)
const epochOf = (st, media) => now() + ((media - st.time) / (st.rate || 1)) * 1000;

function planMix(A, scan, opts = {}) {
  const Ag = A.grid, out = { sync: false, rate: 1, semis: 0, style: 'fade', beats: settings.beats, notes: [] };
  const aBeat = Ag && Ag.conf >= 0.35;
  const bBeat = scan && scan.ok && scan.conf >= 0.35;
  // tempo: pick half/normal/double time, whichever needs the smallest change
  if (aBeat && bBeat) {
    let best = null;
    for (const mlt of [1, 2, 0.5]) { const r = (Ag.heardBpm * mlt) / scan.bpm; if (!best || Math.abs(r - 1) < Math.abs(best.r - 1)) best = { r, mlt }; }
    out.tempoChange = best.r - 1; out.mlt = best.mlt;
    if (Math.abs(best.r - 1) <= (opts.mashup ? Math.max(settings.maxTempo, 0.25) : settings.maxTempo)) { out.sync = true; out.rate = best.r; if (best.mlt !== 1) out.notes.push(best.mlt === 2 ? 'double-time match' : 'half-time match'); }
    else out.notes.push(`tempos too far apart (${Math.round(Ag.heardBpm)} vs ${Math.round(scan.bpm)} BPM)`);
  } else out.notes.push(!aBeat ? 'no steady beat in the playing track' : 'no steady beat in the new track');
  // key: Camelot rules; relative major/minor (e.g. C minor & E♭ major) mixes as is
  const ka = A.heardKey, kb = scan && scan.key;
  out.compat = DSP.compat(ka, kb);
  if (ka && kb && (settings.keyMatch || opts.mashup) && out.compat.kind === 'clash' && scan.canShift !== false) { // two songs at once must be in key
    const fix = DSP.bestShift(ka, kb, opts.mashup ? 3 : 2);
    if (fix.semis) { out.semis = fix.semis; out.compat = fix.result; out.notes.push(`key shifted ${fix.semis > 0 ? '+' : ''}${fix.semis} → ${fix.key.camelot}`); }
  }
  const harmonic = out.compat.kind !== 'clash';
  out.mixIn = scan ? scan.mixIn || 0 : 0;
  const S = scan && scan.structure, gm = scan && scan.gridMedia;
  // drops start phrases: line the start up with the drop's bar grid (the quick scan can be a beat off)
  if (S && gm && S.drops && S.drops.length) { const bar = 4 * gm.period, d0 = S.drops[0].t; out.mixIn = Math.max(0, d0 - Math.floor((d0 - out.mixIn + 0.05) / bar) * bar); }
  if (opts.mashup) {
    out.style = 'mashup'; out.beats = 4; out.beatMs = aBeat ? Ag.periodMs : 500;
    // vocals usually start after the intro: begin the mashup there
    if (!opts.keepPos && S && S.introEnd > out.mixIn + 1 && S.introEnd < (scan.duration || 1e9) * 0.5) out.mixIn = S.introEnd;
    return out;
  }
  // a drop we can land on the beat: the new song's drop comes in exactly when the transition ends
  // (needs 16+ beats of the new song before its drop, and a straight tempo match: half/double time would land it off)
  const drop = S && gm && S.drops && S.drops.find((d) => d.t >= 16 * gm.period - 0.05 && d.t > out.mixIn + 8 * gm.period);
  let s = settings.style;
  // auto, like a DJ: big drop coming -> drop swap; in sync -> EQ blend (or a filter sweep to hide a key clash);
  // out of sync -> echo out on the beat; no steady beat to work with (ballads, ambient) -> reverb wash
  if (s === 'auto') s = out.sync ? (drop && harmonic && out.mlt === 1 ? 'drop' : harmonic ? 'blend' : 'filter') : (aBeat ? 'echo' : 'wash');
  if (s === 'drop' && out.mlt && out.mlt !== 1) { out.notes.push('drop swap needs the same tempo (not half/double time)'); s = harmonic ? 'blend' : 'filter'; }
  if (s === 'drop' && !(out.sync && drop)) { out.notes.push(drop ? 'drop swap needs matching tempos' : 'no drop found yet (it shows up once the song is prepared)'); s = out.sync ? 'blend' : 'echo'; }
  if (!out.sync && (s === 'blend' || s === 'filter')) s = aBeat ? 'echo' : 'wash';
  if ((s === 'echo' || s === 'brake' || s === 'cut') && !aBeat) s = 'wash';
  out.style = s;
  out.beatMs = aBeat ? Ag.periodMs : 1000;
  if (s === 'drop') {
    // ride the new song's build-up over the old song: 16 or 32 beats before its drop
    const avail = Math.floor((drop.t - Math.max(0, out.mixIn - 4 * gm.period)) / gm.period);
    out.beats = avail >= 32 && settings.beats >= 32 ? 32 : 16;
    out.mixIn = Math.max(0, drop.t - out.beats * gm.period);
    out.dropMedia = drop.t;
    out.notes.push('drop swap: the new drop lands as the old song leaves');
  }
  if (s === 'fade' || (s === 'wash' && !aBeat)) { out.beats = s === 'wash' ? 9 : 8; out.beatMs = 1000; }
  if (s === 'wash' && aBeat) out.beats = 16;
  if (s === 'echo') out.beats = 12;
  if (s === 'cut') out.beats = 1;
  if (s === 'brake') out.beats = 4;
  // level match
  if (settings.levelMatch && A.loudDb != null && scan && scan.loudDb != null) out.trimDb = clamp(A.loudDb + (A.trimDb || 0) - scan.loudDb, -6, 6);
  return out;
}

// the next good place on the playing song to start (or land) a transition: an 8-bar phrase boundary when we know
// the song's structure, otherwise the next bar line
function nextBoundary(Ad, notBefore, beatsAfter = 0) {
  const A = Ad.st, g = A.grid; if (!g) return notBefore;
  const S = knownFor(Ad) && knownFor(Ad).structure, bar = 4 * g.periodMs;
  if (S && S.drops && S.drops.length) {
    // phrases run in 32-beat blocks from the first drop (drops start phrases)
    const P = S.period * 32 / (A.rate || 1) * 1000, ref = epochOf(A, S.drops[0].t);
    let k = Math.ceil((notBefore + beatsAfter * g.periodMs - ref) / (P / 2)); // 16-beat halves are fine too
    const t = ref + k * (P / 2) - beatsAfter * g.periodMs;
    // the structure is in song time; the live beat grid is the timing truth: snap onto it
    return g.downbeatEpoch + Math.round((t - g.downbeatEpoch) / g.periodMs) * g.periodMs;
  }
  return g.downbeatEpoch + Math.ceil((notBefore - g.downbeatEpoch) / bar) * bar;
}

async function startMix(outId, inId, trigger) {
  const my = { outId, inId, phase: 'scan', trigger, timers: [], aborted: false, startedAt: now() };
  mix = my; nextId = inId; assignSlot(inId); assignSlot(outId); publishWorld();
  tell(inId, { type: 'role', role: 'in' });
  pushPanels(true);
  // stop any read-ahead (it plays a tab fast and muted) before mixing
  const preps = [...decks.values()].filter((d) => d.prepping);
  for (const d of preps) tell(d.id, { type: 'cancelPrep' });
  if (preps.length) await Promise.race([Promise.all(preps.map((d) => d.prepping)), sleep(5000)]);
  if (my.aborted || mix !== my) return;
  let scan = knownFor(decks.get(inId));
  if (scan) {
    scan = { ...scan, ok: true, cached: true };
    const r = await request(inId, { type: 'cue', mediaTime: scan.mixIn || 0 }, 15000);
    if (!r.ok) scan = null;
  }
  if (!scan) {
    toast(inId, 'Reading the beat and key…', 0);
    scan = await request(inId, { type: 'scan' }, 260000);
    if (scan.ok) remember(decks.get(inId), scan);
  }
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
  const together = trigger === 'together', mashup = trigger === 'mashup' || together;
  const plan = planMix(A, scan, { mashup, keepPos: together });
  if (together && !(plan.sync && A.grid)) {
    // can't lock these two (tempos too far apart / no steady beat): still play both, as they are
    mix = null; publishWorld(); Bd.loose = Bd.st && Bd.st.url;
    tell(inId, { type: 'role', role: 'solo' }); tell(inId, { type: 'transport', action: 'play' });
    notifyPanels(`Playing both, but not beat-locked: ${plan.notes[0] || 'no steady beat'}.`);
    toast(inId, `Playing alongside (not beat-locked: ${plan.notes[0] || 'no steady beat'})`, 4000);
    pushPanels(true); return;
  }
  if (mashup && scan.canShift === false && !together) { abortMix('this site blocks the audio processor a mashup needs'); return; }
  if (mashup && !together && !plan.sync) { abortMix(`a mashup needs both songs on the beat (${plan.notes[0] || 'tempos too far apart'})`); return; }
  my.plan = plan; my.sync = plan.sync; my.locked = mashup && plan.sync; // songs playing together stay locked until unlocked
  // when: a phrase/bar line of the playing song, far enough ahead for the new tab to seek and buffer
  const lead = 2200, P = plan.beatMs;
  let start = now() + lead;
  if (trigger === 'end' && isFinite(A.duration)) {
    const total = plan.beats * P, endEpoch = epochOf(A, A.duration);
    const S = knownFor(Ad) && knownFor(Ad).structure;
    // mix where the song's outro starts (like a DJ), else so that it finishes before the song ends
    const outro = S && S.outroStart && S.outroStart < A.duration - 4 ? epochOf(A, S.outroStart) : null;
    start = Math.max(start, outro && outro + total < endEpoch + 2000 ? outro : endEpoch - total - 8000);
  }
  if (plan.style !== 'fade' && plan.style !== 'wash' && A.grid) {
    if (plan.style === 'drop') start = nextBoundary(Ad, start + plan.beats * P, 0) - plan.beats * P; // the drop lands on a phrase
    else start = nextBoundary(Ad, start);
  } else if (A.grid) start = nextBoundary(Ad, start);
  if (trigger === 'end' && isFinite(A.duration) && A.grid) {
    const endEpoch = epochOf(A, A.duration), total = (plan.style === 'echo' ? 12 : plan.beats) * P, bar = 4 * A.grid.periodMs;
    while (start + total > endEpoch - 500 && start - bar > now() + lead) start -= bar;
  }
  my.startEpoch = start;
  const inEpoch = plan.style === 'echo' ? start + 4 * P : start;
  const total = plan.style === 'echo' ? 12 * P : plan.beats * P;
  my.endEpoch = start + total;
  my.phase = 'scheduled';
  const bpmTxt = scan.bpm ? `${scan.bpm.toFixed(1)} BPM` : 'no beat';
  const keyTxt = scan.key ? `${scan.key.short} (${scan.key.camelot})` : 'key ?';
  toast(inId, `${bpmTxt} · ${keyTxt} · ${plan.compat.label}. ${styleName(plan.style)} in ${Math.max(1, Math.round((start - now()) / 1000))} s`, 6000);
  const host = Bd.st && Bd.st.host || '*';
  tell(inId, { type: 'startAt', epoch: inEpoch, mediaTime: plan.mixIn, rate: plan.rate, semis: plan.semis, trimDb: plan.trimDb, style: plan.style, startLatencyMs: startLat[host] });
  const common = { type: 'automate', startEpoch: start, beatMs: P, beats: plan.beats, style: plan.style };
  tell(outId, { ...common, dir: 'out' });
  tell(inId, { ...common, dir: 'in' });
  if (plan.sync && A.grid) tell(inId, { type: 'follow', grid: A.grid, reset: true });
  if (mashup) {
    const v = together ? 'both' : settings.mashupVocals;
    if (v !== 'both') { tell(outId, { type: 'vocal', mode: v === 'b' ? 'inst' : 'vox', at: start }); tell(inId, { type: 'vocal', mode: v === 'b' ? 'vox' : 'inst', at: start }); }
    my.timers.push(setTimeout(() => { if (mix === my) { my.phase = 'mashup'; pushPanels(true); } }, Math.max(0, start - now())));
    // a mashup has no end to check, so check now that the new song really plays
    my.timers.push(setTimeout(() => { const b = decks.get(inId); if (mix === my && !(b && b.st && b.st.playing)) abortMix('the new song did not start', false, 'out'); }, Math.max(0, start - now()) + 3000));
  } else {
    my.timers.push(setTimeout(() => { if (mix === my) { my.phase = 'mixing'; pushPanels(true); } }, Math.max(0, inEpoch - now())));
    my.timers.push(setTimeout(() => finishMix(my), Math.max(0, my.endEpoch - now() + 250)));
  }
  pushPanels(true);
}

// LOCK: songs playing together are held at one tempo, in key and on the beat. Unlock to play with it; locking
// again puts the new song straight back on the playing song's tempo, key and beat.
function lockMix(on) {
  const my = mix; if (!my || !my.plan || (my.phase !== 'mashup' && my.phase !== 'scheduled')) return;
  if (!on) { my.locked = false; my.unlocked = true; tell(my.inId, { type: 'unfollow' }); pushPanels(true); return; }
  const A = decks.get(my.outId), B = decks.get(my.inId);
  if (!A || !B || !A.st || !A.st.grid || !B.st) return notifyPanels('Both songs need a steady beat to lock.');
  const bpmB = (my.scan && my.scan.bpm) || (B.st.grid && B.st.grid.trackBpm); if (!bpmB) return notifyPanels('No beat read on the new song yet.'); // the song's own tempo, read at speed 1 (a live reading still holds any hand-made change)
  let best = null; for (const mlt of [1, 2, 0.5]) { const r = (A.st.grid.heardBpm * mlt) / bpmB; if (!best || Math.abs(r - 1) < Math.abs(best - 1)) best = r; }
  if (Math.abs(best - 1) > 0.25) return notifyPanels('Tempos are too far apart to lock.');
  tell(my.inId, { type: 'shift', semis: my.plan.semis || 0 });
  tell(A.id, { type: 'shift', semis: 0 });
  tell(my.inId, { type: 'rate', rate: best });
  tell(my.inId, { type: 'follow', grid: A.st.grid, reset: true, snap: true });
  my.locked = true; my.unlocked = false; pushPanels(true);
}

// leave a mashup: keep one song, blend the other out over 4 bars on the beat
function endMashup(keepWhich) {
  const my = mix; if (!my || my.phase !== 'mashup') return;
  const keepId = keepWhich === 'in' ? my.inId : my.outId, goId = keepWhich === 'in' ? my.outId : my.inId;
  const Ad = decks.get(my.outId); if (!Ad || !Ad.st) return abortMix('the playing tab is gone', true, 'in');
  const P = (Ad.st.grid && Ad.st.grid.periodMs) || my.plan.beatMs;
  const start = nextBoundary(Ad, now() + 400);
  my.phase = 'ending-mashup'; my.endEpoch = start + 16 * P;
  for (const id of [keepId, goId]) tell(id, { type: 'vocal', mode: 'off', at: id === keepId ? start : start + 8 * P });
  tell(goId, { type: 'automate', startEpoch: start, beatMs: P, beats: 16, style: 'fade', dir: 'out' });
  my.timers.push(setTimeout(() => {
    if (mix !== my) return;
    if (keepWhich === 'in') return finishMix(my);
    my.aborted = true; mix = null;
    tell(my.inId, { type: 'unfollow' }); tell(my.inId, { type: 'fadeOutPause', sec: 0.2 });
    publishWorld(); setMaster(my.outId); pushPanels(true);
  }, Math.max(0, my.endEpoch - now() + 200)));
  pushPanels(true);
}

function finishMix(my) {
  if (mix !== my || my.aborted) return;
  const B = decks.get(my.inId);
  if (!B || !B.st || !B.st.playing) return abortMix('the new track did not start', false, 'out');
  my.ending = true;
  const A = decks.get(my.outId), drums = A && A.st && A.st.drums;
  tell(my.outId, { type: 'finishOut' });
  tell(my.inId, { type: 'unfollow' });
  if (drums && drums !== 'off') { tell(my.outId, { type: 'drums', pattern: 'off' }); tell(my.inId, { type: 'drums', pattern: drums }); } // the drum machine follows the music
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
  for (const id of [my.inId, my.outId]) if (decks.has(id)) tell(id, { type: 'vocal', mode: 'off' });
  const inLive = decks.has(my.inId) && (my.phase === 'mixing' || my.phase === 'mashup' || my.phase === 'ending-mashup');
  if (keep === 'in' && inLive) {
    tell(my.inId, { type: 'unfollow' }); tell(my.inId, { type: 'settle' });
    if (decks.has(my.outId)) tell(my.outId, { type: 'fadeOutPause', sec: 1.2 });
    setMaster(my.inId);
  } else {
    if (decks.has(my.outId)) tell(my.outId, { type: 'settle' });
    tell(my.inId, { type: 'abortIn', fade: inLive });
    if (keep === 'in' && !decks.has(my.outId)) masterId = null;
  }
  publishWorld();
  if (!quiet) toast(keep === 'in' && inLive ? my.inId : my.outId, `Mix stopped: ${reason}.`, 3000);
  saveState(); pushPanels(true);
}

function styleName(s) { return { together: 'Together', drop: 'Drop swap', blend: 'EQ blend', filter: 'Filter sweep', echo: 'Echo out', wash: 'Reverb wash', brake: 'Tape stop', cut: 'Cut', fade: 'Fade', mashup: 'Mashup' }[s] || s; }

function onMasterStatus(d) {
  const st = d.st;
  if (!st.playing || settings.enabled === false) return;
  maybePrep(d);
  if (!settings.autoNext || mix || !isFinite(st.duration) || st.duration < 90) return;
  const left = (st.duration - st.time) / (st.rate || 1);
  const tag = `${d.id}|${st.url}|${Math.round(st.duration)}`;
  if (autoNextDoneFor === tag) return;
  const c = pickNext(); if (!c) return;
  // start getting ready early enough to mix at the outro (prepared songs need ~3 s, others ~20 s to scan)
  const S = knownFor(d) && knownFor(d).structure, need = knownFor(c) ? 12 : 30;
  const outroLeft = S && S.outroStart && S.outroStart < st.duration - 4 ? (S.outroStart - st.time) / (st.rate || 1) : null;
  const go = outroLeft != null && outroLeft > 4 ? outroLeft < need : (left < 55 && left > 15);
  if (go) { autoNextDoneFor = tag; startMix(d.id, c.id, 'end'); }
}

// read queued songs ahead of time while the current one plays, so mixes can land drops and start at outros
let prepBusy = false;
function maybePrep(Ad) {
  if (!settings.prep || prepBusy || mix || now() - lastMixEnd < 20000) return;
  const A = Ad.st, left = isFinite(A.duration) ? (A.duration - A.time) / (A.rate || 1) : 600;
  const c = pickNext(); if (!c || knownFor(c) && knownFor(c).structure || c.prepFailedFor === c.st.url || c.preppedFor === c.st.url || c.playedUrl === c.st.url || !isFinite(c.st.duration)) return;
  const need = (isFinite(c.st.duration) ? c.st.duration / 8 : 60) + 30;
  if (left < need + 20 || c.st.playing || c.st.mode === 'lite') return;
  prepBusy = true;
  c.prepping = request(c.id, { type: 'prep' }, need * 1000 + 120000).then((r) => {
    if (r.ok) { remember(c, r); c.preppedFor = c.st && c.st.url; } else if (r.reason !== 'cancelled') c.prepFailedFor = c.st && c.st.url;
  }).finally(() => { prepBusy = false; c.prepping = null; pushPanels(true); });
  pushPanels(true);
}

// ------------------------------------------------------------------ manual controls
function mixNow(inId) {
  if (mix) return;
  if (settings.enabled === false) return notifyPanels('Ralp DJ is switched off. Turn it on (⏻) to mix.');
  const target = inId || (pickNext() || {}).id;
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
function viewSlots() {
  const v = { A: slots.A && decks.has(slots.A) ? slots.A : null, B: slots.B && decks.has(slots.B) ? slots.B : null };
  const nx = pickNext(); if (nx && v.A !== nx.id && v.B !== nx.id) { if (!v.B) v.B = nx.id; else if (!v.A) v.A = nx.id; }
  return v;
}
function snapshot() {
  const list = [...decks.values()].filter((d) => d.st).map((d) => { const k = knownFor(d); return { id: d.id, tabId: d.tabId, ...d.st, prepping: !!d.prepping, known: k && { bpm: k.bpm, key: k.key, structure: k.structure } }; });
  return {
    // an empty deck shows the song that would play next
    type: 'state', decks: list, masterId, nextId, slots: viewSlots(), xfader, settings,
    mix: mix && { outId: mix.outId, inId: mix.inId, phase: mix.phase, locked: !!mix.locked, trigger: mix.trigger, startEpoch: mix.startEpoch, endEpoch: mix.endEpoch, plan: mix.plan, scan: mix.scan && { bpm: mix.scan.bpm, key: mix.scan.key, conf: mix.scan.conf, cached: !!mix.scan.cached } },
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
      case 'settings': setSettings(m.patch); break;
      case 'ignoreTab': {
        const d = decks.get(m.id); if (!d) break;
        if (m.on) ignoredTabs.add(d.tabId); else ignoredTabs.delete(d.tabId);
        saveIgnored();
        for (const x of decks.values()) if (x.tabId === d.tabId) { x.ignored = !!m.on; post(x, { type: 'ignore', on: !!m.on }); if (m.on) post(x, { type: 'neutral' }); }
        if (m.on) { if (mix && (mix.inId === d.id || mix.outId === d.id)) abortMix('that tab is ignored now', false, mix.outId === d.id ? 'in' : 'out'); if (masterId === d.id) { masterId = null; publishWorld(); } if (nextId === d.id) nextId = null; saveState(); }
        break;
      }
      case 'mixNow': mixNow(m.id); break;
      case 'abort': abortMix('stopped from the console'); break;
      case 'mashup': if (settings.enabled === false) { notifyPanels('Ralp DJ is switched off.'); break; } if (!mix && masterId) { const t = m.id || (pickNext() || {}).id; if (t) startMix(masterId, t, 'mashup'); else notifyPanels('Open another song in a tab (paused) to mash it up with this one.'); } break;
      case 'endMashup': endMashup(m.keep); break;
      case 'prepNow': { const d = decks.get(m.id); if (d && !prepBusy && !mix && settings.enabled !== false && !skipped(d)) { d.prepFailedFor = null; d.preppedFor = null; prepBusy = true; d.prepping = request(d.id, { type: 'prep' }, 400000).then((r) => { if (r.ok) remember(d, r); }).finally(() => { prepBusy = false; d.prepping = null; pushPanels(true); }); } break; }
      case 'setNext': nextId = m.id; assignSlot(m.id); saveState(); break;
      case 'deck': {
        const meddle = m.cmd && ['rate', 'nudge', 'shift', 'unfollow'].includes(m.cmd.type);
        if (meddle && mix && mix.locked && (m.id === mix.inId || m.id === mix.outId)) { notifyPanels('Locked: both songs are held at the same tempo, key and beat. Press UNLOCK to change that.'); break; }
        tell(m.id, m.cmd); break;
      }
      case 'lock': lockMix(!!m.on); break;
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
      case 'unsync': if (mix && mix.locked && (m.id === mix.inId || m.id === mix.outId)) { notifyPanels('Locked: press UNLOCK first.'); break; } tell(m.id, { type: 'unfollow' }); break;
    }
    pushPanels(true);
  });
  port.postMessage(snapshot());
}

async function setSettings(patch) {
  const wasOn = settings.enabled !== false;
  settings = { ...settings, ...patch };
  await chrome.storage.local.set({ settings });
  if (wasOn && settings.enabled === false) {
    abortMix('Ralp DJ is switched off', true);
    for (const d of decks.values()) { if (d.prepping) post(d, { type: 'cancelPrep' }); post(d, { type: 'neutral' }); }
  }
  publishWorld(); pushPanels(true);
}
chrome.commands?.onCommand.addListener(async (cmd) => {
  await ready;
  if (cmd === 'toggle-power') { await setSettings({ enabled: settings.enabled === false }); if (masterId) toast(masterId, `Ralp DJ ${settings.enabled === false ? 'off: tabs play normally' : 'on'}`, 2500); }
  if (cmd === 'mix-now') mixNow();
  if (cmd === 'toggle-automix') {
    settings.autoMix = !settings.autoMix; await chrome.storage.local.set({ settings }); publishWorld(); pushPanels(true);
    if (masterId) toast(masterId, `Auto-mix ${settings.autoMix ? 'on' : 'off'}`, 2000);
  }
});

// re-attach decks after the service worker restarts
chrome.runtime.onStartup?.addListener(() => {});
