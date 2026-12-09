/*
 * Ralp DJ deck engine: runs in every page/frame. Turns the page's <video>/<audio> into a DJ deck:
 *   media element -> [analysis tap + key shift worklet] -> 3-band isolator EQ -> filters -> echo -> faders -> speakers
 * and does what the conductor (service worker) asks: scan the beat & key, start on a beat, run the
 * transition automation, and phase-lock to the other deck's beat grid while mixing.
 */
(() => {
  'use strict';
  if (window.__ralpDJ) return;
  window.__ralpDJ = true;
  const DSP = globalThis.RalpDSP;
  if (!DSP || !chrome?.runtime?.id) return;

  const now = () => performance.timeOrigin + performance.now(); // shared wall clock (ms) across tabs
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const dbToGain = (db) => Math.pow(10, db / 20);
  // stop any automation on an AudioParam from time t and hold its current value there. Unlike
  // cancelScheduledValues, this also ends a value curve that is already running (new events inside a
  // running curve throw an error).
  const hold = (p, t) => { if (p.cancelAndHoldAtTime) p.cancelAndHoldAtTime(t); else { const v = p.value; p.cancelScheduledValues(t); p.setValueAtTime(v, t); } };
  const isMedia = (n) => n instanceof HTMLMediaElement;
  const alive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };

  // ---------------------------------------------------------------- messaging
  let port = null, myId = null, world = { masterId: null, masterPlaying: false, autoMix: true };
  function connect() {
    if (port || !alive()) return;
    try { port = chrome.runtime.connect({ name: 'deck' }); } catch { port = null; return; }
    port.onMessage.addListener((m) => deck.onCommand(m));
    port.onDisconnect.addListener(() => { port = null; if (alive() && deck.el && !deck.el.paused) setTimeout(connect, 800); });
    send({ type: 'hello', top: window === window.top });
    deck.report(true);
  }
  try { chrome.runtime.onMessage.addListener((m) => { if (m && m.type === 'ralp-ping' && deck.el) { connect(); deck.report(true); } }); } catch { /* */ }
  function send(m) { if (!port) connect(); try { port && port.postMessage(m); } catch { port = null; } }
  try {
    chrome.storage.session.get('world').then((r) => { if (r.world) world = r.world; }).catch(() => {});
    chrome.storage.session.onChanged.addListener((ch) => { if (ch.world) world = ch.world.newValue || world; });
  } catch { /* storage.session not exposed: fall back to asking the conductor */ }

  // ---------------------------------------------------------------- audio graph
  const WORKLET_URL = chrome.runtime.getURL('src/worklet.js');

  // sites that encrypt their audio (DRM): routing it through Web Audio would only give silence, for good
  const DRM_HOSTS = /(^|\.)(spotify\.com|music\.apple\.com|tidal\.com|deezer\.com|music\.amazon\.[a-z.]+|netflix\.com|primevideo\.com|disneyplus\.com|hulu\.com|max\.com|pandora\.com)$/;
  function canHijack(el) {
    if (DRM_HOSTS.test(location.hostname)) return false;
    if (el.mediaKeys) return false; // DRM (Spotify, Netflix...): Web Audio would only hear silence
    const src = el.currentSrc || el.src;
    if (!src) return false;
    if (src.startsWith('blob:') || src.startsWith('data:')) return true; // MSE streams (YouTube, SoundCloud...)
    try { if (new URL(src, location.href).origin === location.origin) return true; } catch { /* ignore */ }
    return el.crossOrigin != null; // cross-origin without CORS would play silence through Web Audio
  }

  let sharedCtx = null, workletReady = null;
  async function buildGraph(el) {
    // one audio context per page (each context is its own audio thread)
    if (!sharedCtx || sharedCtx.state === 'closed') sharedCtx = new AudioContext({ latencyHint: 'interactive' });
    const ctx = sharedCtx;
    try { await Promise.race([ctx.resume(), sleep(400)]); } catch { /* ignore */ }
    if (ctx.state !== 'running') return null;
    const G = (v = 1) => { const g = ctx.createGain(); g.gain.value = v; return g; };
    const BQ = (type, f, q = Math.SQRT1_2) => { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; return b; };
    const g = { ctx, el };
    g.dry = G(1);           // transition fader (automation)
    g.dry.gain.value = deck.premute ? 0 : 1;
    g.src = ctx.createMediaElementSource(el);
    g.input = G(1);
    g.src.connect(g.input);
    // 3-band isolator: Linkwitz-Riley style crossovers at 220 Hz and 3.2 kHz so a band can be fully killed
    const XL = 220, XH = 3200;
    const chains = [[BQ('lowpass', XL), BQ('lowpass', XL)], [BQ('highpass', XL), BQ('highpass', XL), BQ('lowpass', XH), BQ('lowpass', XH)], [BQ('highpass', XH), BQ('highpass', XH)]];
    g.eqUser = [G(), G(), G()]; g.eqAuto = [G(), G(), G()];
    g.sum = G(1);
    chains.forEach((chain, i) => {
      let n = g.input; for (const f of chain) { n.connect(f); n = f; }
      n.connect(g.eqUser[i]); g.eqUser[i].connect(g.eqAuto[i]); g.eqAuto[i].connect(g.sum);
    });
    // filter knob (user) + filter sweeps (automation)
    g.uLP = BQ('lowpass', 20000, 0.9); g.uHP = BQ('highpass', 10, 0.9);
    g.aLP = BQ('lowpass', 20000, 0.9); g.aHP = BQ('highpass', 10, 0.9);
    g.sum.connect(g.uLP); g.uLP.connect(g.uHP); g.uHP.connect(g.aLP); g.aLP.connect(g.aHP);
    // echo (for echo-out transitions): send -> delay <-> feedback(hp) -> wet
    g.send = G(0); g.delay = ctx.createDelay(4); g.delay.delayTime.value = 0.25; g.fb = G(0); g.fbHP = BQ('highpass', 250);
    g.aHP.connect(g.send); g.send.connect(g.delay); g.delay.connect(g.fbHP); g.fbHP.connect(g.fb); g.fb.connect(g.delay);
    g.mix = G(1);
    g.aHP.connect(g.dry); g.dry.connect(g.mix); g.delay.connect(g.mix);
    // reverb (for wash-outs): send -> convolver (impulse made on first use) -> damped return
    g.verbSend = G(0); g.verb = ctx.createConvolver(); g.verbLP = BQ('lowpass', 6000); g.verbRet = G(0.9);
    g.aHP.connect(g.verbSend); g.verbSend.connect(g.verb); g.verb.connect(g.verbLP); g.verbLP.connect(g.verbRet); g.verbRet.connect(g.mix);
    g.fader = G(1); g.xf = G(1); g.trim = G(1);
    g.mix.connect(g.fader); g.fader.connect(g.xf); g.xf.connect(g.trim);
    g.meter = ctx.createAnalyser(); g.meter.fftSize = 512; g.meterBuf = new Float32Array(512);
    g.trim.connect(g.meter); g.trim.connect(ctx.destination);
    g.sr = ctx.sampleRate;
    g.lat = 0;
    // analysis tap + pitch shifter on the audio thread
    try {
      if (!workletReady) workletReady = ctx.audioWorklet.addModule(WORKLET_URL).catch((e) => { workletReady = null; throw e; });
      await workletReady;
      const node = new AudioWorkletNode(ctx, 'ralp-deck', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
      g.src.disconnect(); g.src.connect(node); node.connect(g.input);
      node.port.onmessage = (e) => deck.onBlock(g, e.data.samples, e.data.frame / g.sr, e.data.lat / g.sr);
      g.worklet = node; g.canShift = true;
    } catch (err) {
      // page CSP blocked the worklet: analyse with a ScriptProcessor instead (no key shift)
      const sp = ctx.createScriptProcessor(2048, 2, 1), z = G(0);
      g.src.connect(sp); sp.connect(z); z.connect(ctx.destination);
      sp.onaudioprocess = (e) => {
        const b = e.inputBuffer, L = b.getChannelData(0), R = b.numberOfChannels > 1 ? b.getChannelData(1) : L;
        const m = new Float32Array(L.length); for (let i = 0; i < m.length; i++) m[i] = (L[i] + R[i]) * 0.5;
        deck.onBlock(g, m, e.playbackTime - 2 * L.length / g.sr, 0);
      };
      g.sp = sp; g.canShift = false;
    }
    return g;
  }

  // ---------------------------------------------------------------- deck
  const deck = {
    el: null, g: null, graphs: new WeakMap(), mode: 'none', role: 'idle', premute: false,
    an: null, gen: 0, speed: 1, ourRate: 1, baseRate: 1, semis: 0, trimDb: 0, user: { fader: 1, xf: 1, eq: [1, 1, 1], filter: 0 },
    tempo: null, key: null, lastTempoT: 0, lastReport: 0, follow: null, pllT: 0, pllI: 0, mediaMap: [], scanning: false,
    startLatencyMs: 40, liteBaseVol: null, liteTimer: null, rolePending: null, lastAd: false, waveAcc: [],

    // -------- element lifecycle
    async attach(el) {
      if (this.el !== el) {
        if (this.el && this.el.dataset) delete this.el.dataset.ralpSoft;
        this.el = el; this.tempo = null; this.key = null; this.keyFromScan = false; this.follow = null;
        this.g = this.graphs.get(el) || null;
        this.an = this.g ? new DSP.Analyzer(this.g.sr) : null;
      }
      if (this.g || this.mode === 'lite-locked') return;
      if (!canHijack(el)) { this.mode = 'lite'; return; }
      if (el.__ralpBuilding) return el.__ralpBuilding;
      el.__ralpBuilding = (async () => {
        let mutedByUs = false;
        if (this.premute && !el.muted) { el.muted = true; mutedByUs = true; } // until our mute-able graph exists
        try {
          const g = await buildGraph(el);
          if (g) { this.graphs.set(el, g); if (this.el === el) { this.g = g; this.an = new DSP.Analyzer(g.sr); this.mode = 'full'; this.applyUser(); } }
          else this.mode = 'lite';
        } catch (e) { console.warn('[Ralp DJ] graph failed', e); this.mode = 'lite'; }
        finally { if (mutedByUs) el.muted = false; el.__ralpBuilding = null; }
      })();
      return el.__ralpBuilding;
    },

    async onPlay(el) {
      connect();
      const amMaster = world.masterId && world.masterId === myId;
      const incoming = world.autoMix && world.masterPlaying && !amMaster && !this.scanning && this.role !== 'in' && this.role !== 'master';
      if (this.scanning || this.role === 'in') { await this.attach(el); return; }
      this.premute = incoming;
      if (incoming) this.setDry(0, 0);
      await this.attach(el);
      if (incoming) { this.setDry(0, 0); if (this.mode === 'lite') this.liteMute(true); }
      else if (this.g && this.fadeInNext) {
        this.resetAuto(true); this.rampDry(1, this.endFaded ? 1.6 : 0.35, 0, 0);
      }
      this.fadeInNext = false; this.endFaded = false; this.softStopping = false;
      send({ type: 'play', incoming, ...this.info() });
      if (incoming) {
        // failsafe: if the conductor never answers, play normally
        clearTimeout(this.rolePending);
        this.rolePending = setTimeout(() => { if (this.role === 'idle' && this.premute) this.unmute(); }, 2500);
      }
      this.report(true);
    },

    unmute(sec = 0.04) { this.premute = false; this.setDry(1, sec); this.liteMute(false); },
    setDry(v, sec) {
      const g = this.g; if (!g) return;
      const t = g.ctx.currentTime, p = g.dry.gain;
      hold(p, t);
      if (sec > 0) p.linearRampToValueAtTime(v, t + sec); else p.setValueAtTime(v, t);
    },
    // equal-power ramp of the transition fader (cos/sin), so fades don't dip or bump in loudness
    rampDry(to, sec, delaySec = 0, fromV) {
      const g = this.g; if (!g) return;
      const p = g.dry.gain, t = g.ctx.currentTime + delaySec, from = fromV != null ? fromV : p.value, N = 48, a = new Float32Array(N);
      for (let i = 0; i < N; i++) { const x = i / (N - 1); const w = to > from ? Math.sin(x * Math.PI / 2) : Math.cos(x * Math.PI / 2); a[i] = to > from ? from + (to - from) * w : to + (from - to) * w; }
      hold(p, g.ctx.currentTime); if (fromV != null) p.setValueAtTime(from, g.ctx.currentTime + 0.001);
      p.setValueCurveAtTime(a, Math.max(g.ctx.currentTime + 0.006, t), Math.max(0.03, sec));
    },
    ensureVerb() {
      const g = this.g; if (!g || g.verb.buffer) return;
      const sr = g.sr, len = Math.round(sr * 2.8), b = g.ctx.createBuffer(2, len, sr);
      for (let c = 0; c < 2; c++) {
        const d = b.getChannelData(c); let lp = 0;
        for (let i = 0; i < len; i++) {
          const t = i / sr, damp = 0.2 + 0.75 * Math.min(1, t / 2.2); // later reflections get darker
          lp += (1 - damp) * ((Math.random() * 2 - 1) - lp);
          d[i] = t < 0.012 ? 0 : lp * Math.exp(-t * 2.6) * 0.5;
        }
      }
      g.verb.buffer = b;
    },
    glideShift(semis, ms) { const g = this.g; if (g && g.worklet) g.worklet.port.postMessage({ type: 'glide', semis, ms }); },

    // -------- smooth stop / start (what a DJ does instead of a dead stop)
    softPause() {
      const g = this.g, ms = +(this.el && this.el.dataset.ralpSoft) || 600; if (!g) return;
      this.softStopping = true;
      if (world.softStop === 'tape' && g.worklet) { this.glideShift(this.semis - 30, ms); this.rampDry(0, ms / 1000 * 0.95); }
      else this.rampDry(0, ms / 1000);
    },
    softResume() {
      this.softStopping = false;
      this.setShift(this.semis); this.rampDry(1, 0.15);
    },
    afterRealPause() {
      if (!this.softStopping) return;
      this.softStopping = false;
      this.setShift(this.semis);
      this.fadeInNext = true; // next play comes back in smoothly
    },
    // same-tab song changes (playlists, autoplay): echo/wash the ending, fade the next song in
    endFadeCheck() {
      const el = this.el, g = this.g;
      if (!g || this.endFaded || !world.trackFade || world.mixing || this.role === 'in' || this.role === 'out' || this.scanning || this.premute) return;
      if (world.masterId && world.masterId !== myId) return;
      const dur = el.duration; if (!isFinite(dur) || dur < 45 || isAd() || el.loop) return;
      const left = (dur - el.currentTime) / (el.playbackRate || 1);
      if (left > 4.2 || left < 0.4) return;
      this.endFaded = true; this.fadeInNext = true;
      const ctx = g.ctx, t = ctx.currentTime, tp = this.tempo, T = Math.max(0.5, left - 0.15);
      if (tp && tp.confidence > 0.3) { // beat-synced echo out
        const P = tp.periodSec;
        g.delay.delayTime.setValueAtTime(P * 0.75, t);
        hold(g.fb.gain, t); g.fb.gain.setValueAtTime(0.5, t);
        hold(g.send.gain, t); g.send.gain.setValueAtTime(0, t); g.send.gain.linearRampToValueAtTime(0.7, t + Math.min(P, T / 3));
        hold(g.aHP.frequency, t); g.aHP.frequency.setValueAtTime(10, t); g.aHP.frequency.exponentialRampToValueAtTime(500, t + T);
      } else { // reverb wash
        this.ensureVerb();
        hold(g.verbSend.gain, t); g.verbSend.gain.setValueAtTime(0, t); g.verbSend.gain.linearRampToValueAtTime(0.8, t + T * 0.6);
      }
      this.rampDry(0, T * 0.85, T * 0.1);
    },
    // stop all transition automation but glide the fader back up instead of jumping
    settle() {
      const g = this.g; if (!g) return this.resetAuto();
      const v = g.dry.gain.value;
      this.resetAuto(true); this.rampDry(1, 0.6, 0, v);
    },
    fadeOutPause(sec) {
      const el = this.el; if (!el) return;
      clearTimeout(this.fadePauseTimer);
      if (this.g) this.rampDry(0, sec); else if (this.mode === 'lite') this.liteMute(true);
      this.fadePauseTimer = setTimeout(() => {
        el.pause();
        setTimeout(() => { this.resetAuto(); this.liteMute(false); this.setShift(0); if (this.baseRate !== 1) this.setRate(1); this.setTrim(0); this.report(true); }, 80);
      }, sec * 1000 + 30);
    },
    liteMute(on) {
      if (this.mode !== 'lite' || !this.el) return;
      if (on) { if (this.liteBaseVol == null) this.liteBaseVol = this.el.volume; this.el.volume = 0; }
      else if (this.liteBaseVol != null) { this.el.volume = this.liteBaseVol; this.liteBaseVol = null; }
    },

    // -------- clocks
    ctxToEpoch(t) {
      const ctx = this.g.ctx, ts = ctx.getOutputTimestamp();
      if (ts && ts.performanceTime > 0) return performance.timeOrigin + ts.performanceTime + (t - ts.contextTime) * 1000;
      return now() + (t - ctx.currentTime + (ctx.outputLatency || ctx.baseLatency || 0)) * 1000;
    },
    epochToCtx(ms) {
      const ctx = this.g.ctx, ts = ctx.getOutputTimestamp();
      if (ts && ts.performanceTime > 0) return ts.contextTime + (ms - performance.timeOrigin - ts.performanceTime) / 1000;
      return ctx.currentTime + (ms - now()) / 1000 - (ctx.outputLatency || ctx.baseLatency || 0);
    },

    // -------- analysis (called for every 2048-sample block from the audio thread)
    onBlock(g, samples, t, latSec) {
      if (g !== this.g || !this.an) return;
      const el = this.el;
      if (el.paused || el.seeking) return;
      const ad = isAd();
      if (ad !== this.lastAd) { this.lastAd = ad; this.an.reset(); }
      if (ad) return;
      this.lat = latSec;
      this.an.speed = this.speed;
      this.an.push(samples, t);
      // media-time mapping (used by scans): element clock vs. audio clock
      const tEnd = t + samples.length / g.sr;
      this.mediaMap.push(el.currentTime - this.ourRateActual() * tEnd);
      if (this.mediaMap.length > 60) this.mediaMap.shift();
      const ct = g.ctx.currentTime;
      if (!this.scanning && ct - this.lastTempoT > 1 && this.an.seconds() > 6) {
        this.lastTempoT = ct;
        const tp = this.an.tempo(20, this.speed);
        if (tp) this.tempo = tp;
        // keep the scan's key until live listening has heard more of the song than the scan did
        const k = this.an.key(); if (k && (!this.keyFromScan || this.an.chromaFrames > 180)) { this.key = k; this.keyFromScan = false; }
      }
      if (this.follow && ct - this.pllT > 0.5) { this.pllT = ct; this.pll(); }
      this.endFadeCheck();
      const w = this.an.takeWave();
      for (let i = 0; i < w.length; i += 3) { const a = w[i], b = w[i + 1] || a, c = w[i + 2] || a; this.waveAcc.push([Math.max(a[0], b[0], c[0]), Math.max(a[1], b[1], c[1]), Math.max(a[2], b[2], c[2])]); }
      if (this.waveAcc.length > 120) this.waveAcc.splice(0, this.waveAcc.length - 120);
      if (now() - this.lastReport > 150) this.report();
    },
    ourRateActual() { return this.el ? this.el.playbackRate : 1; },

    grid() {
      const tp = this.tempo; if (!tp || !this.g || this.speed !== 1) return null;
      const r = this.el.playbackRate || 1;
      // heard tempo = analysed tempo (analysis already hears the current playback rate)
      return {
        anchorEpoch: this.ctxToEpoch(tp.anchor) + (this.lat || 0) * 1000,
        downbeatEpoch: this.ctxToEpoch(tp.downbeat) + (this.lat || 0) * 1000,
        periodMs: tp.periodSec * 1000, heardBpm: tp.bpm, trackBpm: tp.bpm / r, conf: tp.confidence, downbeatConf: tp.downbeatConfidence,
      };
    },

    // -------- phase-lock loop: keep our beats on the master's beats by nudging playback rate
    pll() {
      const F = this.follow; if (!F || !this.an || this.el.paused) return;
      const P = F.periodMs / 1000;
      const r = this.an.phaseFor(P, Math.max(2, 4.5 * P)); // short window = little lag (tuned in sim: ~4 beats)
      if (!r || r.strength < 1.25) return;
      const mine = this.ctxToEpoch(r.anchor) + (this.lat || 0) * 1000;
      let d = ((mine - F.anchorEpoch) / F.periodMs) % 1; if (d < -0.5) d += 1; if (d >= 0.5) d -= 1;
      this.lastPhaseErrMs = d * F.periodMs;
      if (this.firstLock) { this.firstLock = false; if (Math.abs(this.lastPhaseErrMs) < 200) send({ type: 'startErr', ms: this.lastPhaseErrMs }); }
      // d > 0: our beats land late -> play slightly faster
      this.pllI = clamp(this.pllI + 0.015 * d, -0.02, 0.02);
      const corr = Math.abs(d) < 0.01 ? this.pllI : clamp(0.25 * d + this.pllI, -0.06, 0.06);
      this.setRate(this.baseRate * (1 + corr), true);
    },

    setRate(rate, internal) {
      const el = this.el; if (!el) return;
      rate = clamp(rate, 0.5, 2.5);
      this.ourRate = rate; if (el.playbackRate !== rate) this.internalRateChange = true;
      el.preservesPitch = this.speed === 1; // key lock (except during the fast scan)
      el.playbackRate = rate;
      if (!internal) this.baseRate = rate;
    },

    setShift(semis) {
      this.semis = semis;
      const g = this.g; if (g && g.worklet) g.worklet.port.postMessage({ type: 'shift', semis });
    },
    setTrim(db) { this.trimDb = clamp(db, -9, 9); if (this.g) this.g.trim.gain.setTargetAtTime(dbToGain(this.trimDb), this.g.ctx.currentTime, 0.2); },

    applyUser() {
      const g = this.g, u = this.user; if (!g) return;
      const t = g.ctx.currentTime, set = (p, v) => p.setTargetAtTime(v, t, 0.02);
      set(g.fader.gain, u.fader); set(g.xf.gain, u.xf);
      u.eq.forEach((v, i) => set(g.eqUser[i].gain, v));
      const f = u.filter; // -1 = low-pass down to 120 Hz, 0 = off, +1 = high-pass up to 3 kHz
      set(g.uLP.frequency, f < 0 ? 20000 * Math.pow(120 / 20000, -f) : 20000);
      set(g.uHP.frequency, f > 0 ? 10 * Math.pow(300, f) : 10);
      set(g.trim.gain, dbToGain(this.trimDb));
    },

    // -------- transition automation
    automate(c) {
      const g = this.g;
      if (!g) return this.automateLite(c);
      const ctx = g.ctx, n0 = ctx.currentTime, t0 = this.epochToCtx(c.startEpoch), P = c.beatMs / 1000, T = c.beats * P;
      const params = [g.dry.gain, g.eqAuto[0].gain, g.eqAuto[1].gain, g.eqAuto[2].gain, g.aLP.frequency, g.aHP.frequency, g.send.gain, g.fb.gain, g.verbSend.gain];
      if (c.style === 'wash' && c.dir === 'out') this.ensureVerb();
      for (const p of params) hold(p, n0);
      const at = (p, t, v) => p.setValueAtTime(v, Math.max(n0 + 0.005, t));
      const lin = (p, t, v) => p.linearRampToValueAtTime(v, Math.max(n0 + 0.01, t));
      const ex = (p, t, v) => p.exponentialRampToValueAtTime(v, Math.max(n0 + 0.01, t));
      const curve = (p, t, dur, up) => {
        const N = 64, a = new Float32Array(N);
        for (let i = 0; i < N; i++) { const x = i / (N - 1); a[i] = up ? Math.sin(x * Math.PI / 2) : Math.cos(x * Math.PI / 2); }
        const s = Math.max(n0 + 0.01, t); const d = Math.max(0.05, t + dur - s);
        p.setValueAtTime(up ? 0 : 1, s - 0.001 > n0 ? s - 0.001 : n0); p.setValueCurveAtTime(a, s, d);
      };
      const [lo, mid, hi] = g.eqAuto.map((x) => x.gain);
      const swap = t0 + T / 2;
      const s = c.style, dir = c.dir;
      if (dir === 'in') {
        if (s === 'blend') {
          at(g.dry.gain, t0 - 0.002, 0); curve(g.dry.gain, t0, T / 2, true);
          at(lo, t0, 0); at(lo, swap - 0.015, 0); lin(lo, swap, 1);
          at(mid, t0, 0.65); lin(mid, swap, 1);
          at(hi, t0, 0.4); lin(hi, swap, 1);
        } else if (s === 'filter') {
          at(g.dry.gain, t0 - 0.002, 0); curve(g.dry.gain, t0, T * 0.25, true);
          at(g.aLP.frequency, t0, 280); ex(g.aLP.frequency, t0 + T * 0.75, 20000);
          at(lo, t0, 0); at(lo, swap - 0.015, 0); lin(lo, swap, 1);
        } else if (s === 'echo') {
          at(g.dry.gain, t0 + 4 * P - 0.006, 0); lin(g.dry.gain, t0 + 4 * P, 1);
        } else if (s === 'cut' || s === 'brake') {
          at(g.dry.gain, t0 - 0.006, 0); lin(g.dry.gain, t0, 1);
        } else if (s === 'wash') { // comes in under the other track's reverb tail
          at(g.dry.gain, t0 - 0.002, 0); curve(g.dry.gain, t0 + T * 0.25, T * 0.6, true);
          at(g.aLP.frequency, t0, 900); ex(g.aLP.frequency, t0 + T * 0.85, 20000);
        } else { // fade
          at(g.dry.gain, t0 - 0.002, 0); curve(g.dry.gain, t0, T, true);
        }
      } else {
        if (s === 'blend') {
          at(lo, swap - 0.015, 1); lin(lo, swap, 0);
          at(hi, swap, 1); lin(hi, t0 + T * 0.9, 0.3);
          at(mid, swap, 1); lin(mid, t0 + T, 0.6);
          curve(g.dry.gain, swap, T / 2, false);
        } else if (s === 'filter') {
          at(g.aHP.frequency, t0, 10); ex(g.aHP.frequency, t0 + T, 1500);
          at(lo, swap - 0.015, 1); lin(lo, swap, 0);
          curve(g.dry.gain, t0 + T * 0.7, T * 0.3, false);
        } else if (s === 'echo') {
          g.delay.delayTime.setValueAtTime(P * 0.75, Math.max(n0, t0 - 0.05));
          at(g.fb.gain, t0, 0.55); at(g.send.gain, t0, 0); lin(g.send.gain, t0 + P, 0.75);
          at(g.aHP.frequency, t0, 10); ex(g.aHP.frequency, t0 + 4 * P, 600);
          at(g.dry.gain, t0 + 4 * P - 0.012, 1); lin(g.dry.gain, t0 + 4 * P, 0);
          at(g.send.gain, t0 + 4 * P, 0.75); lin(g.send.gain, t0 + 4 * P + 0.02, 0);
          at(g.fb.gain, t0 + 10 * P, 0.55); lin(g.fb.gain, t0 + 12 * P, 0);
        } else if (s === 'cut') {
          at(g.dry.gain, t0 - 0.008, 1); lin(g.dry.gain, t0, 0);
        } else if (s === 'brake') { // tape stop over the last 2 beats, the new track drops on the one
          const bt = Math.max(n0 + 0.02, t0 - 2 * P);
          const ms = Math.max(200, (t0 - bt) * 1000);
          clearTimeout(this.brakeTimer);
          this.brakeTimer = setTimeout(() => { if (this.g === g) this.glideShift(this.semis - 30, ms); }, Math.max(0, (bt - ctx.currentTime) * 1000 - 10));
          at(g.dry.gain, bt, 1); lin(g.dry.gain, t0 - 0.02, 0.25); lin(g.dry.gain, t0, 0);
        } else if (s === 'wash') { // reverb wash out with a rising high-pass
          at(g.verbSend.gain, t0, 0); lin(g.verbSend.gain, t0 + T * 0.4, 0.9);
          at(g.aHP.frequency, t0, 10); ex(g.aHP.frequency, t0 + T * 0.7, 700);
          curve(g.dry.gain, t0 + T * 0.1, T * 0.55, false);
        } else {
          curve(g.dry.gain, t0, T, false);
        }
      }
      this.premute = false;
    },

    automateLite(c) {
      const el = this.el; if (!el) return;
      clearInterval(this.liteTimer);
      const base = this.liteBaseVol != null ? this.liteBaseVol : el.volume;
      this.liteBaseVol = base;
      const s = c.style, dir = c.dir, T = c.beats * c.beatMs, dly = s === 'echo' ? 4 * c.beatMs : 0;
      this.liteTimer = setInterval(() => {
        const x = (now() - c.startEpoch - (dir === 'in' ? dly : 0)) / (s === 'cut' || s === 'echo' ? 1 : (s === 'blend' ? T / 2 : T));
        let v;
        if (s === 'cut' || s === 'echo') v = x >= 0 ? 1 : 0;
        else if (dir === 'out' && s === 'blend') v = clamp(1 - (now() - c.startEpoch - T / 2) / (T / 2), 0, 1);
        else v = clamp(x, 0, 1);
        if (dir === 'out') v = (s === 'blend') ? v : 1 - v;
        el.volume = clamp(base * (dir === 'in' ? Math.sin(v * Math.PI / 2) : v), 0, 1);
        if (now() > c.startEpoch + T + dly + 200) { clearInterval(this.liteTimer); if (dir === 'in') { el.volume = base; this.liteBaseVol = null; } }
      }, 40);
    },

    resetAuto(keepTails) {
      const g = this.g;
      clearInterval(this.liteTimer); clearTimeout(this.brakeTimer); clearTimeout(this.fadePauseTimer);
      if (g) {
        const t = g.ctx.currentTime;
        const neutral = [[g.dry.gain, 1], [g.eqAuto[0].gain, 1], [g.eqAuto[1].gain, 1], [g.eqAuto[2].gain, 1], [g.aLP.frequency, 20000], [g.aHP.frequency, 10], [g.send.gain, 0], [g.verbSend.gain, 0]];
        for (const [p, v] of neutral) { hold(p, t); p.setValueAtTime(v, t + 0.01); }
        // let echo repeats ring out instead of chopping them
        hold(g.fb.gain, t); g.fb.gain.setValueAtTime(g.fb.gain.value, t); g.fb.gain.linearRampToValueAtTime(0, t + (keepTails ? 0.05 : 1.5));
        if (this.glideActive !== false) this.setShift(this.semis);
      }
      if (this.liteBaseVol != null && this.el) { this.el.volume = this.liteBaseVol; this.liteBaseVol = null; }
    },

    // -------- scan the incoming track quickly (muted, 2x speed, pitch unlocked: same notes an octave up)
    cancelled(gen) { return gen !== this.gen; },
    async scan() {
      const el = this.el, gen = this.gen;
      if (el && !this.g) { this.premute = true; await this.attach(el); }
      if (!el || !this.g || !this.an) return { ok: false, reason: this.mode === 'lite' ? 'This site does not let extensions hear its audio' : 'no audio', mixIn: el ? el.currentTime : 0 };
      this.scanning = true;
      try {
        if (isAd()) { toast('Waiting for the ad to finish (skip it to mix sooner)…', 0); send({ type: 'waitingAd' }); }
        await waitNoAd(el, 180000);
        toast('Reading the beat and key…', 0);
        const dur = el.duration;
        const start = el.currentTime < 4 ? 0 : el.currentTime;
        const w1 = await this.scanWindow(start, 9, gen);
        if (this.cancelled(gen)) return this.scanCancelled(el, start);
        let best = w1, w2 = null;
        if ((!w1 || !w1.tempo || w1.tempo.confidence < 0.5) && isFinite(dur) && dur > 100) {
          w2 = await this.scanWindow(Math.min(dur - 30, Math.max(start + 25, dur * 0.3)), 9, gen);
          if (this.cancelled(gen)) return this.scanCancelled(el, start);
          if (w2 && w2.tempo && (!best || !best.tempo || w2.tempo.confidence > best.tempo.confidence)) best = w2;
        }
        const chroma = new Float64Array(12), bass = new Float64Array(12);
        for (const w of [w1, w2]) if (w) for (let i = 0; i < 12; i++) { chroma[i] += w.chroma[i]; bass[i] += w.bass[i]; }
        const key = DSP.estimateKey(chroma, bass);
        el.pause();
        this.speed = 1; this.setRate(1); el.preservesPitch = true;
        const firstSound = w1 && w1.firstSoundMedia != null ? w1.firstSoundMedia : start;
        let mixIn = Math.max(start, firstSound - 0.05), aligned = false;
        const tp = best && best.tempo;
        if (tp && best === w1) {
          // start on the first downbeat after the music begins
          const bar = 4 * tp.periodMedia;
          const k = Math.ceil((mixIn - 0.03 - tp.downbeatMedia) / bar);
          mixIn = Math.max(0, tp.downbeatMedia + k * bar); aligned = true;
        }
        el.currentTime = mixIn;
        this.key = key; this.keyFromScan = !!key; this.tempo = null;
        return {
          ok: !!tp, bpm: tp ? tp.bpm : null, conf: tp ? tp.confidence : 0, key: key && pickKey(key),
          gridMedia: tp ? { downbeat: tp.downbeatMedia, period: tp.periodMedia } : null,
          mixIn, aligned, loudDb: best ? best.loudDb : null, duration: dur,
        };
      } finally {
        this.scanning = false; this.speed = 1;
      }
    },

    scanCancelled(el, start) {
      el.pause(); this.speed = 1; this.setRate(1); el.preservesPitch = true;
      try { el.currentTime = start; } catch { /* */ }
      return { ok: false, reason: 'cancelled', mixIn: start };
    },
    async scanWindow(pos, wallSec, gen) {
      const el = this.el;
      this.setDry(0, 0); this.premute = true;
      await seekTo(el, pos);
      this.speed = 2; this.setRate(2); el.preservesPitch = false;
      this.an.reset(); this.an.speed = 2; this.mediaMap = [];
      try { await el.play(); } catch (e) { return null; }
      const t0 = now();
      while (this.an.seconds() < wallSec && now() - t0 < wallSec * 3000) {
        await sleep(200);
        if (gen != null && this.cancelled(gen)) break;
        if (isAd()) { await waitNoAd(el, 180000); await seekTo(el, pos); this.an.reset(); this.mediaMap = []; if (el.paused) await el.play().catch(() => {}); }
        if (el.ended) break;
      }
      el.pause();
      const an = this.an;
      const tp = an.tempo(wallSec + 1, 2);
      const off = median(this.mediaMap);
      const toMedia = (t) => off + 2 * t;
      return {
        tempo: tp && { bpm: tp.bpm, confidence: tp.confidence, downbeatMedia: toMedia(tp.downbeat), periodMedia: tp.periodSec * 2 },
        chroma: Float64Array.from(an.chroma), bass: Float64Array.from(an.bassChroma),
        firstSoundMedia: an.firstSoundTime != null ? toMedia(an.firstSoundTime) : null,
        loudDb: an.loudnessDb(),
      };
    },

    // -------- start playing so that `mediaTime` is heard at `epoch`
    async startAt(c) {
      const el = this.el; if (!el) return;
      const gen = this.gen;
      this.role = 'in';
      if (isAd()) await waitNoAd(el, 120000);
      if (this.cancelled(gen)) return;
      el.pause();
      this.speed = 1;
      this.setRate(c.rate || 1);
      this.setShift(c.semis || 0);
      if (c.trimDb != null) this.setTrim(c.trimDb);
      this.setDry(c.style === 'cut' || c.style === 'echo' ? 0 : 0, 0);
      const lead = 0.5, rate = c.rate || 1;
      const from = Math.max(0, c.mediaTime - lead * rate);
      await seekTo(el, from);
      if (isAd()) { send({ type: 'startFailed', reason: 'an ad started in the new tab' }); return; }
      if (this.cancelled(gen)) return;
      const outLat = this.g ? (this.g.ctx.outputLatency || this.g.ctx.baseLatency || 0) * 1000 : 0;
      const playAt = c.epoch - ((c.mediaTime - from) / rate) * 1000 - (c.startLatencyMs != null ? c.startLatencyMs : this.startLatencyMs) - outLat;
      if (playAt < now() - 300) { send({ type: 'startFailed', reason: 'the new tab was not ready in time' }); return; }
      await this.waitEpoch(playAt - 15);
      if (this.cancelled(gen)) return;
      while (now() < playAt) { /* last few ms: spin for accuracy */ }
      try { await el.play(); } catch (e) { send({ type: 'startFailed', reason: 'the browser would not start the new tab (open it once)' }); return; }
      this.firstLock = true; // the phase-lock's first reading tells us how late the start was
    },

    // wait on the audio clock: an AudioNode 'ended' event is not throttled like timers in background tabs
    waitEpoch(ms) {
      return new Promise((res) => {
        const wait = ms - now();
        if (wait <= 0) return res();
        if (!this.g) return setTimeout(res, wait);
        const ctx = this.g.ctx, s = ctx.createConstantSource(), z = ctx.createGain();
        z.gain.value = 0; s.connect(z); z.connect(ctx.destination);
        s.onended = () => { s.disconnect(); z.disconnect(); res(); };
        s.start(); s.stop(ctx.currentTime + wait / 1000);
      });
    },

    onCommand(m) {
      switch (m.type) {
        case 'id': myId = m.id; if (m.world) world = m.world; break;
        case 'world': world = m.world; break;
        case 'role':
          clearTimeout(this.rolePending);
          this.role = m.role;
          if (m.role === 'master' || m.role === 'solo') { if (this.premute) this.unmute(); }
          if (m.role === 'idle') { this.follow = null; }
          break;
        case 'scan': this.scan().then((r) => send({ type: 'scanResult', reqId: m.reqId, ...r })).catch((e) => send({ type: 'scanResult', reqId: m.reqId, ok: false, reason: String(e) })); break;
        case 'startAt': this.startAt(m); break;
        case 'automate': this.automate(m); break;
        case 'follow': this.follow = m.grid; if (m.reset) this.pllI = 0; break;
        case 'unfollow': this.follow = null; this.setRate(this.baseRate * (1 + this.pllI)); break;
        case 'finishOut':
          this.gen++;
          if (this.el) this.el.pause();
          setTimeout(() => { this.resetAuto(); this.setShift(0); this.setRate(1); this.setTrim(0); this.role = 'idle'; this.follow = null; this.report(true); }, 80);
          break;
        case 'abortIn': {
          this.gen++; this.follow = null; this.role = 'idle';
          const el = this.el;
          if (m.fade && el && !el.paused) { this.fadeOutPause(0.8); break; }
          this.resetAuto(); this.setShift(0);
          if (el && !el.paused) el.pause();
          if (el && this.speed !== 1) { this.speed = 1; this.setRate(1); el.preservesPitch = true; }
          break;
        }
        case 'settle': this.settle(); break;
        case 'fadeOutPause': this.gen++; this.role = 'idle'; this.follow = null; this.fadeOutPause(m.sec || 1); break;
        case 'resetAuto': this.resetAuto(); break;
        case 'glide': this.glide(m.rate, m.seconds); break;
        case 'user':
          if (m.key === 'eq') this.user.eq[m.band] = m.value; else this.user[m.key] = m.value;
          this.applyUser(); break;
        case 'trim': this.setTrim(m.db); break;
        case 'shift': this.setShift(m.semis); break;
        case 'rate': this.setRate(m.rate); break;
        case 'nudge': { const b = this.baseRate; this.setRate(b * (1 + m.amount), true); setTimeout(() => this.setRate(b * (1 + (this.follow ? this.pllI : 0)), true), 400); break; }
        case 'transport':
          if (!this.el) break;
          if (m.action === 'play') { this.unmute(); this.el.play().catch(() => {}); }
          if (m.action === 'pause') this.el.pause();
          if (m.action === 'seek') this.el.currentTime = clamp(m.time, 0, this.el.duration || 0);
          break;
        case 'toast': toast(m.text, m.ms); break;
        case 'ping': this.report(true); break;
      }
    },

    async glide(target, seconds) {
      const start = this.baseRate, steps = Math.max(1, Math.round(seconds / 2));
      for (let i = 1; i <= steps; i++) {
        await sleep(2000);
        if (this.follow || this.role === 'in') return;
        this.setRate(start + (target - start) * i / steps);
      }
    },

    info() {
      const el = this.el, md = navigator.mediaSession && navigator.mediaSession.metadata;
      let title = md && md.title && !isAd() ? md.title : document.title.replace(/^\(\d+\)\s*/, '').replace(/\s*[-–|]\s*YouTube( Music)?$/i, '');
      let art = md && md.artwork && md.artwork.length ? md.artwork[md.artwork.length - 1].src : null;
      const v = /[?&]v=([\w-]{11})/.exec(location.search);
      if (!art && v) art = `https://i.ytimg.com/vi/${v[1]}/mqdefault.jpg`;
      return { title: title || location.hostname, artist: md && md.artist || '', art, url: location.href, host: location.hostname, duration: el ? el.duration : null };
    },

    softMark() {
      const el = this.el; if (!el) return;
      const on = this.mode === 'full' && world.softStop && world.softStop !== 'off' && !this.scanning && this.role !== 'in' && !world.mixing && !el.paused && !isAd();
      const v = on ? (world.softStop === 'tape' ? '900' : '600') : '';
      if ((el.dataset.ralpSoft || '') !== v) { if (v) el.dataset.ralpSoft = v; else delete el.dataset.ralpSoft; }
    },
    report(force) {
      const el = this.el; if (!el) return;
      this.softMark();
      if (!force && now() - this.lastReport < 140) return;
      this.lastReport = now();
      let level = 0;
      if (this.g && !el.paused) { this.g.meter.getFloatTimeDomainData(this.g.meterBuf); for (const v of this.g.meterBuf) level = Math.max(level, Math.abs(v)); }
      const grid = this.grid(), k = this.key;
      const wave = this.waveAcc.splice(0).map((b) => b.map((x) => Math.round(x * 100) / 100));
      send({
        type: 'status', ...this.info(), playing: !el.paused && !el.ended, ended: el.ended, time: el.currentTime, rate: el.playbackRate, baseRate: this.baseRate,
        semis: this.semis, mode: this.mode, canShift: !!(this.g && this.g.canShift), role: this.role, scanning: this.scanning, ad: isAd(), level,
        grid, key: k && pickKey(k), heardKey: k && pickKey(DSP.transpose(k, this.semis)), loudDb: this.an ? this.an.loudnessDb() : null,
        trimDb: this.trimDb, user: this.user, wave, phaseErrMs: this.follow ? this.lastPhaseErrMs : null, analysedSec: this.an ? this.an.seconds() : 0,
      });
    },
  };

  function pickKey(k) { return { tonic: k.tonic, mode: k.mode, name: k.name, short: k.short, camelot: k.camelot, num: k.num, letter: k.letter, confidence: k.confidence }; }
  function median(a) { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; }
  function isAd() { return !!document.querySelector('.html5-video-player.ad-showing, .ad-showing .html5-video-player'); }
  async function waitNoAd(el, maxMs) { const t = now(); while (isAd() && now() - t < maxMs) await sleep(300); }
  function seekTo(el, t) {
    return new Promise((res) => {
      if (Math.abs(el.currentTime - t) < 0.01 && el.readyState >= 3) return res();
      const done = () => { el.removeEventListener('seeked', done); clearTimeout(to); waitReady(el).then(res); };
      const to = setTimeout(done, 4000);
      el.addEventListener('seeked', done);
      el.currentTime = t;
    });
  }
  function waitReady(el) {
    return new Promise((res) => {
      if (el.readyState >= 3) return res();
      const done = () => { el.removeEventListener('canplay', done); clearTimeout(to); res(); };
      const to = setTimeout(done, 3000);
      el.addEventListener('canplay', done);
    });
  }

  // ---------------------------------------------------------------- page events
  // only audible, song-length media counts: muted autoplay clips, looping backgrounds and hover previews don't
  const audible = (el) => !el.muted && el.volume > 0.001 && !el.loop && !(isFinite(el.duration) && el.duration < 30);
  document.addEventListener('play', (e) => {
    const el = e.target; if (!isMedia(el)) return;
    if (el === deck.el || audible(el)) deck.onPlay(el);
  }, true);
  // a muted clip the user unmutes becomes a real track
  document.addEventListener('volumechange', (e) => {
    const el = e.target; if (!isMedia(el) || el === deck.el || el.paused || deck.scanning) return;
    if (audible(el)) deck.onPlay(el);
  }, true);
  document.addEventListener('ralpdj:softpause', (e) => { if (e.target === deck.el) deck.softPause(); }, true);
  document.addEventListener('ralpdj:softresume', (e) => { if (e.target === deck.el) deck.softResume(); }, true);
  const relay = (type) => document.addEventListener(type, (e) => {
    if (!isMedia(e.target) || e.target !== deck.el || deck.scanning) return;
    if (type === 'ratechange') {
      if (deck.internalRateChange) { deck.internalRateChange = false; return; }
      if (deck.an) deck.an.reset(); // the page changed speed itself
    }
    if (type === 'emptied' || type === 'loadedmetadata') {
      if (deck.an) deck.an.reset(); deck.tempo = null; deck.key = null; deck.keyFromScan = false;
      // a new song in this element: the key shift, tempo match and loudness trim belonged to the old one
      if (type === 'loadedmetadata' && deck.role !== 'in' && !isAd()) {
        if (deck.semis) deck.setShift(0);
        if (deck.trimDb) deck.setTrim(0);
        if (deck.baseRate !== 1 && Math.abs(e.target.playbackRate - deck.baseRate) < 1e-6) deck.setRate(1);
        deck.follow = null;
      }
    }
    if (type === 'pause') deck.afterRealPause();
    if (type === 'seeked' && deck.endFaded && isFinite(e.target.duration) && e.target.duration - e.target.currentTime > 5) { deck.endFaded = false; deck.fadeInNext = false; deck.resetAuto(true); }
    send({ type, ...deck.info() });
    deck.report(true);
  }, true);
  ['pause', 'ended', 'seeked', 'ratechange', 'loadedmetadata', 'emptied'].forEach(relay);
  // a tab that already has a track loaded (paused) is a candidate for "up next"
  const announce = () => { const el = [...document.querySelectorAll('video, audio')].find((x) => (x.currentSrc || x.src) && !x.loop && !(isFinite(x.duration) && x.duration < 30)); if (el && !deck.el) { deck.el = el; connect(); deck.report(true); } };
  setTimeout(announce, 2500);

  // ---------------------------------------------------------------- tiny on-page toast
  let toastEl = null, toastTimer = null;
  function toast(text, ms = 3500) {
    if (window !== window.top) return;
    if (!toastEl) {
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483647;pointer-events:none';
      const root = host.attachShadow({ mode: 'closed' });
      root.innerHTML = '<style>.t{font:600 13px/1.35 ui-sans-serif,system-ui,-apple-system,sans-serif;color:#f4f1ff;background:rgba(18,14,30,.92);border:1px solid rgba(190,140,255,.45);box-shadow:0 8px 30px rgba(0,0,0,.45);padding:10px 14px;border-radius:12px;max-width:340px;opacity:0;transform:translateY(6px);transition:.2s}.t.on{opacity:1;transform:none}.b{color:#c79bff;margin-right:6px}</style><div class="t" role="status" aria-live="polite"><span class="b">Ralp DJ</span><span class="x"></span></div>';
      (document.body || document.documentElement).appendChild(host);
      toastEl = root.querySelector('.t');
    }
    toastEl.querySelector('.x').textContent = text;
    toastEl.classList.add('on');
    clearTimeout(toastTimer);
    if (ms > 0) toastTimer = setTimeout(() => toastEl.classList.remove('on'), ms);
  }
})();
