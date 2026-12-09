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
  // short-form video feeds are not music to mix: YouTube Shorts, TikTok, Instagram Reels
  const shortForm = () => (/(^|\.)youtube\.com$/.test(location.hostname) && location.pathname.startsWith('/shorts')) || /(^|\.)tiktok\.com$/.test(location.hostname) || (/(^|\.)instagram\.com$/.test(location.hostname) && /^\/(reels?|stories)\//.test(location.pathname));
  // Ralp DJ switched off, this tab ignored, or a short-form feed: leave the page alone
  const off = () => world.enabled === false || deck.ignored || shortForm();
  const alive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };

  // ---------------------------------------------------------------- messaging
  let port = null, myId = null, world = { masterId: null, masterPlaying: false, autoMix: true }, worldKnown = false;
  let worldWait = null; const knowWorld = () => { worldKnown = true; if (worldWait) { worldWait(); worldWait = null; } };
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
    chrome.storage.session.get('world').then((r) => { if (r.world) { world = r.world; knowWorld(); } }).catch(() => {});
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
    g.send.connect(g.delay); g.delay.connect(g.fbHP); g.fbHP.connect(g.fb); g.fb.connect(g.delay);
    g.mix = G(1);
    // performance effects (pads on the console): flanger, phaser and a beat gate sit in line
    g.bHP = BQ('highpass', 10, 0.9); g.aHP.connect(g.bHP); // build-up filter (separate from transitions)
    g.fxSum = G(1); g.bHP.connect(g.fxSum);
    g.flD = ctx.createDelay(0.05); g.flD.delayTime.value = 0.006; g.flFb = G(0.6); g.flWet = G(0);
    g.bHP.connect(g.flD); g.flD.connect(g.flFb); g.flFb.connect(g.flD); g.flD.connect(g.flWet); g.flWet.connect(g.fxSum);
    g.flLfo = ctx.createOscillator(); g.flLfo.frequency.value = 0.25; g.flDepth = G(0.003);
    g.flLfo.connect(g.flDepth); g.flDepth.connect(g.flD.delayTime);
    g.phWet = G(0); g.phLfo = ctx.createOscillator(); g.phLfo.frequency.value = 0.5; g.phDepth = G(650); g.phLfo.connect(g.phDepth);
    { let n = g.bHP; for (let i = 0; i < 4; i++) { const ap = BQ('allpass', 900 + i * 250, 0.7); g.phDepth.connect(ap.frequency); n.connect(ap); n = ap; } n.connect(g.phWet); g.phWet.connect(g.fxSum); }
    g.gate = G(1); g.fxSum.connect(g.gate);
    g.pad = G(1); g.gate.connect(g.pad); // one-shot performance pads (stutter, echo-out breaks) own this gain
    g.post = g.pad; // everything after the effects reads from here
    g.post.connect(g.dry); g.dry.connect(g.mix); g.delay.connect(g.mix);
    // echo and reverb pads have their own lines so they never fight the transition automation
    g.uSend = G(0); g.uDelay = ctx.createDelay(4); g.uDelay.delayTime.value = 0.375; g.uFb = G(0.5); g.uFbHP = BQ('highpass', 300); g.uFbLP = BQ('lowpass', 5000);
    g.dry.connect(g.uSend); g.uSend.connect(g.uDelay); g.uDelay.connect(g.uFbHP); g.uFbHP.connect(g.uFbLP); g.uFbLP.connect(g.uFb); g.uFb.connect(g.uDelay); g.uDelay.connect(g.mix);
    g.uVerb = G(0); g.dry.connect(g.uVerb);
    // reverb (for wash-outs): send -> convolver (impulse made on first use) -> damped return
    g.verbSend = G(0); g.verb = ctx.createConvolver(); g.verbLP = BQ('lowpass', 6000); g.verbRet = G(0.9);
    g.post.connect(g.send); g.post.connect(g.verbSend); g.uVerb.connect(g.verb); g.verbSend.connect(g.verb); g.verb.connect(g.verbLP); g.verbLP.connect(g.verbRet); g.verbRet.connect(g.mix);
    g.fader = G(1); g.xf = G(1); g.trim = G(1);
    g.mix.connect(g.fader); g.fader.connect(g.xf); g.xf.connect(g.trim);
    g.meter = ctx.createAnalyser(); g.meter.fftSize = 512; g.meterBuf = new Float32Array(512);
    g.trim.connect(g.meter); g.trim.connect(ctx.destination);
    // extras that belong to the mix, not the song: build-up riser, impact, drum machine
    g.extra = G(1); g.extra.connect(g.xf);
    g.drumBus = G(0); g.drumBus.connect(g.xf);
    { const len = ctx.sampleRate * 2, b = ctx.createBuffer(1, len, ctx.sampleRate), d = b.getChannelData(0); for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1; g.noise = b; }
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
    fx: { echo: false, reverb: false, flanger: false, phaser: false, gate: false }, vocal: 'off', drumPattern: 'off', rolling: 0, scratching: false, building: null, structure: null,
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
      const incoming = !off() && world.autoMix && world.masterPlaying && !amMaster && !this.scanning && this.role !== 'in' && this.role !== 'master';
      if (this.scanning || this.role === 'in') { await this.attach(el); return; }
      this.premute = incoming;
      if (incoming) this.setDry(0, 0);
      await this.attach(el);
      if (incoming) { this.setDry(0, 0); if (this.mode === 'lite') this.liteMute(true); }
      else if (this.g && this.fadeInNext) {
        this.resetAuto(true); this.rampDry(1, this.endFaded ? 1.6 : 0.35, 0, 0);
      } else if (this.g && (this.premute || this.g.dry.gain.value < 0.5) && this.role !== 'out') {
        // left muted by a read-ahead, cue or cancelled mix: this play is the user's, so let it be heard
        this.resetAuto(true); this.rampDry(1, 0.15, 0, this.g.dry.gain.value);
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
      if (!g || off() || this.endFaded || !world.trackFade || world.mixing || this.role === 'in' || this.role === 'out' || this.scanning || this.premute) return;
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
      const el = this.el, gen = this.gen; if (!el) return;
      clearTimeout(this.fadePauseTimer);
      this.clearPerf();
      if (this.g) this.rampDry(0, sec); else if (this.mode === 'lite') this.liteMute(true);
      this.fadePauseTimer = setTimeout(() => {
        if (gen !== this.gen || this.el !== el) return; // a new mix took this deck meanwhile
        el.pause();
        setTimeout(() => { this.resetAuto(); this.liteMute(false); this.setShift(0); if (this.baseRate !== 1) this.setRate(1); this.setTrim(0); this.report(true); }, 80);
      }, sec * 1000 + 30);
    },
    // performance state belongs to the moment: drop it when a deck hands over or stops
    clearPerf() {
      if (this.g) { this.clearFx(); if (this.rolling || this.scratching) { this.rolling = 0; this.scratching = false; } this.wk({ type: 'slipOff' }); this.wk({ type: 'clearQueue' }); if (this.vocal !== 'off') this.setVocal('off'); }
      if (this.drumPattern !== 'off') this.setDrums('off');
      this.cancelBuild(true); this.cancelPad();
    },
    // back to exactly how the page would sound without Ralp DJ (power off, tab ignored)
    neutral() {
      this.gen++; this.role = 'idle'; this.follow = null; this.premute = false;
      clearTimeout(this.fadePauseTimer); clearTimeout(this.rolePending);
      this.clearPerf(); this.resetAuto(true);
      if (this.el && this.speed !== 1) { this.speed = 1; this.el.preservesPitch = true; }
      this.setShift(0); this.setTrim(0); if (this.el && (this.baseRate !== 1 || this.el.playbackRate !== 1) && this.ourRate !== 1) this.setRate(1);
      this.user = { fader: 1, xf: 1, eq: [1, 1, 1], filter: 0 }; this.applyUser();
      if (this.g) this.setDry(1, 0.05); this.liteMute(false);
      toast('', -1); this.report(true);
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
      if (this.structRec) { this.recStruct(g, samples, t); return; }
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
      const w = this.an.takeWave(); if (this.scanning) w.length = 0;
      for (let i = 0; i < w.length; i += 3) { const a = w[i], b = w[i + 1] || a, c = w[i + 2] || a; this.waveAcc.push([Math.max(a[0], b[0], c[0]), Math.max(a[1], b[1], c[1]), Math.max(a[2], b[2], c[2])]); }
      if (this.waveAcc.length > 120) this.waveAcc.splice(0, this.waveAcc.length - 120);
      if (now() - this.lastReport > 150) this.report();
    },
    ourRateActual() { return this.el ? this.el.playbackRate : 1; },
    // whole-song scan: bass and mid energy against media time, read at high speed (band edges scaled by speed)
    recStruct(g, samples, t) {
      const el = this.el, sp = el.playbackRate || 1, N = 1024, sr = g.sr;
      if (!this.sFFT) { this.sFFT = DSP.makeFFT(N); this.sMag = new Float64Array(N / 2); this.sFr = new Float64Array(N); this.sWin = new Float64Array(N); for (let i = 0; i < N; i++) this.sWin[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N); }
      const tEnd = t + samples.length / sr, off = el.currentTime - sp * tEnd;
      if (isFinite(el.duration) && el.currentTime > el.duration - 3 && !el.paused) el.pause(); // stop before 'ended' (autoplay would move on)
      const M = this.sOff || (this.sOff = []);
      if (M.length >= 5 && Math.abs(off - median(M)) > 0.35) { M.length = 0; return; } // stalled or jumped: drop this block
      M.push(off); if (M.length > 15) M.shift();
      if (M.length < 3) return;
      const o = median(M), binHz = sr / N;
      for (let h = 0; h + N <= samples.length; h += N) {
        for (let i = 0; i < N; i++) this.sFr[i] = samples[h + i] * this.sWin[i];
        this.sFFT(this.sFr, this.sMag);
        let b = 0, m = 0;
        for (let k = 1; k < N / 2; k++) { const f = k * binHz / sp, p = this.sMag[k] * this.sMag[k]; if (f >= 30 && f < 150) b += p; else if (f >= 150 && f < 2500) m += p; }
        this.structRec.push({ t: o + sp * (t + (h + N / 2) / sr), bass: b, mid: m });
      }
    },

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
      if (this.pllHold && now() < this.pllHold) return; // the analysis window still holds audio from before a jump
      const P = F.periodMs / 1000;
      const r = this.an.phaseFor(P, Math.max(2, 4.5 * P)); // short window = little lag (tuned in sim: ~4 beats)
      if (!r || r.strength < 1.25) return;
      const mine = this.ctxToEpoch(r.anchor) + (this.lat || 0) * 1000;
      let d = ((mine - F.anchorEpoch) / F.periodMs) % 1; if (d < -0.5) d += 1; if (d >= 0.5) d -= 1;
      this.lastPhaseErrMs = d * F.periodMs;
      // re-lock: jump straight onto the beat (quantize), once the analysis window only holds the new tempo
      if (this.snapAfter && now() < this.snapAfter) { this.setRate(this.baseRate, true); return; } // hold still so the phase reading is clean
      if (this.snapAfter && now() >= this.snapAfter) {
        this.snapAfter = 0;
        if (Math.abs(this.lastPhaseErrMs) > 15) {
          this.el.currentTime = Math.max(0, this.el.currentTime + d * P * this.el.playbackRate); this.pllI = 0;
          this.pllHold = now() + 4.8 * F.periodMs + 200; this.setRate(this.baseRate, true); return;
        }
      }
      if (this.firstLock) { this.firstLock = false; if (Math.abs(this.lastPhaseErrMs) < 200) send({ type: 'startErr', ms: this.lastPhaseErrMs }); }
      // d > 0: our beats land late -> play slightly faster
      this.pllI = clamp(this.pllI + 0.015 * d, -0.02, 0.02);
      const corr = Math.abs(d) < 0.01 ? this.pllI : clamp(0.25 * d + this.pllI, -0.06, 0.06);
      this.setRate(this.baseRate * (1 + corr), true);
    },

    setRate(rate, internal) {
      const el = this.el; if (!el) return;
      rate = clamp(rate, 0.25, 16);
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

    // -------- performance: effects pads, loop rolls, scratch, vocal cut, build-up + drop, drum machine
    beatSec() { const tp = this.tempo; if (tp && tp.confidence > 0.2) return tp.periodSec; if (this.follow) return this.follow.periodMs / 1000; return 0.5; },
    wk(m) { const g = this.g; if (g && g.worklet) { g.worklet.port.postMessage(m); return true; } return false; },
    setFx(name, on) {
      const g = this.g; if (!g || !(name in this.fx)) return;
      this.fx[name] = !!on;
      const t = g.ctx.currentTime, P = this.beatSec(), to = (p, v, tc = 0.03) => p.setTargetAtTime(v, t, tc);
      if (name === 'echo') { if (on) g.uDelay.delayTime.setValueAtTime(clamp(P * 0.75, 0.05, 3.9), t); to(g.uSend.gain, on ? 0.55 : 0); to(g.uFb.gain, on ? 0.55 : 0.35, 0.3); }
      else if (name === 'reverb') { if (on) this.ensureVerb(); to(g.uVerb.gain, on ? 0.5 : 0, 0.08); }
      else if (name === 'flanger') { if (on && !g.flOn) { g.flLfo.start(); g.flOn = true; } g.flLfo.frequency.setValueAtTime(1 / clamp(P * 8, 1, 16), t); to(g.flWet.gain, on ? 0.7 : 0, 0.05); }
      else if (name === 'phaser') { if (on && !g.phOn) { g.phLfo.start(); g.phOn = true; } g.phLfo.frequency.setValueAtTime(1 / clamp(P * 4, 0.5, 8), t); to(g.phWet.gain, on ? 0.9 : 0, 0.05); }
      else if (name === 'gate') {
        if (g.gateOsc) { try { g.gateOsc.stop(); } catch { /* */ } g.gateOsc.disconnect(); g.gateOsc = null; }
        hold(g.gate.gain, t);
        if (on) { // chop the sound on every half beat, in time with the song
          const o = g.ctx.createOscillator(), lp = g.ctx.createBiquadFilter(), d = g.ctx.createGain();
          o.type = 'square'; o.frequency.value = 2 / P; lp.type = 'lowpass'; lp.frequency.value = 90; d.gain.value = 0.5;
          o.connect(lp); lp.connect(d); d.connect(g.gate.gain);
          const gr = this.grid(); let st = t + 0.02;
          if (gr) { const e = now(), k = Math.ceil((e + 30 - gr.anchorEpoch) / gr.periodMs); st = Math.max(st, this.epochToCtx(gr.anchorEpoch + k * gr.periodMs)); }
          g.gate.gain.setValueAtTime(0.5, st); o.start(st); g.gateOsc = o;
        } else g.gate.gain.setTargetAtTime(1, t, 0.01);
      }
      this.report(true);
    },
    clearFx() { for (const k of Object.keys(this.fx)) if (this.fx[k]) this.setFx(k, false); },
    roll(beats) { // beats = 0 releases. The song keeps running underneath and comes back in time.
      if (!beats) { this.rolling = 0; this.wk({ type: 'slipOff' }); }
      else if (this.wk({ type: 'roll', seconds: clamp(this.beatSec() * beats, 0.02, 4) })) { this.rolling = beats; this.scratching = false; }
      this.report(true);
    },
    scratch(on) {
      if (on) { if (this.wk({ type: 'scratchPattern', beatSeconds: this.beatSec(), depth: 0.3 })) { this.scratching = true; this.rolling = 0; } }
      else { this.scratching = false; this.wk({ type: 'slipOff' }); }
      this.report(true);
    },
    setVocal(mode) { if (this.wk({ type: 'vocal', mode })) this.vocal = mode; this.report(true); },
    // tape stop on demand: the record slows to a halt
    brake() {
      const el = this.el, g = this.g; if (!el || el.paused) return;
      if (!g || !g.worklet) { el.pause(); return; }
      const ms = clamp(this.beatSec() * 2000, 500, 1400);
      this.softStopping = true; delete el.dataset.ralpSoft;
      this.glideShift(this.semis - 30, ms); this.rampDry(0, ms / 1000 * 0.95);
      clearTimeout(this.fadePauseTimer);
      this.fadePauseTimer = setTimeout(() => { el.pause(); }, ms + 20);
    },
    // one-shot sounds
    hit(kind, t, vol = 1, bus) {
      const g = this.g; if (!g) return;
      const ctx = g.ctx, out = bus || g.drumBus, v = ctx.createGain(); v.connect(out);
      if (kind === 'kick' || kind === 'boom') {
        const o = ctx.createOscillator(), len = kind === 'boom' ? 0.9 : 0.28;
        o.frequency.setValueAtTime(kind === 'boom' ? 110 : 160, t); o.frequency.exponentialRampToValueAtTime(kind === 'boom' ? 32 : 45, t + (kind === 'boom' ? 0.5 : 0.11));
        v.gain.setValueAtTime(0.0001, t); v.gain.linearRampToValueAtTime(vol, t + 0.003); v.gain.exponentialRampToValueAtTime(0.0008, t + len);
        o.connect(v); o.start(t); o.stop(t + len + 0.02); o.onended = () => v.disconnect(); return o;
      } else {
        const n = ctx.createBufferSource(), f = ctx.createBiquadFilter(); n.buffer = g.noise; n.loop = true;
        const spec = { hat: ['highpass', 7500, 0.045, 0.32], open: ['highpass', 6500, 0.22, 0.28], clap: ['bandpass', 1700, 0.16, 0.6], snare: ['bandpass', 2400, 0.14, 0.55], crash: ['highpass', 4200, 1.6, 0.45] }[kind] || ['highpass', 7000, 0.05, 0.3];
        f.type = spec[0]; f.frequency.value = spec[1]; f.Q.value = kind === 'clap' ? 1.2 : 0.7;
        v.gain.setValueAtTime(0.0001, t); v.gain.linearRampToValueAtTime(spec[3] * vol, t + 0.002); v.gain.exponentialRampToValueAtTime(0.0008, t + spec[2]);
        n.connect(f); f.connect(v); n.start(t, Math.random()); n.stop(t + spec[2] + 0.02); n.onended = () => v.disconnect(); return n;
      }
    },
    // build-up into a drop: rising filter + noise riser + rolls that halve, then everything lands on the one
    build(beats = 8, opts = {}) {
      const g = this.g, gr = this.grid(); if (!g) return null;
      this.cancelBuild(true);
      const ctx = g.ctx, P = gr ? gr.periodMs / 1000 : this.beatSec();
      let startEpoch = now() + 250;
      if (opts.dropEpoch) startEpoch = opts.dropEpoch - beats * P * 1000;
      else if (gr) { const bar = 4 * gr.periodMs, k = Math.ceil((startEpoch - gr.downbeatEpoch) / bar); startEpoch = gr.downbeatEpoch + k * bar; }
      const t0 = Math.max(ctx.currentTime + 0.03, this.epochToCtx(startEpoch)), tD = opts.dropEpoch ? this.epochToCtx(opts.dropEpoch) : t0 + beats * P, T = tD - t0;
      if (T < 0.4) return null;
      const hp = g.bHP.frequency; hold(hp, ctx.currentTime); hp.setValueAtTime(10, t0); hp.exponentialRampToValueAtTime(opts.keepBass ? 180 : 900, tD - 0.02); hp.setValueAtTime(10, tD);
      const n = ctx.createBufferSource(), bp = ctx.createBiquadFilter(), v = ctx.createGain(); n.buffer = g.noise; n.loop = true; bp.type = 'bandpass'; bp.Q.value = 1.1;
      bp.frequency.setValueAtTime(350, t0); bp.frequency.exponentialRampToValueAtTime(7000, tD);
      v.gain.setValueAtTime(0.0001, t0); v.gain.exponentialRampToValueAtTime(0.16, tD - 0.01); v.gain.linearRampToValueAtTime(0, tD + 0.03);
      n.connect(bp); bp.connect(v); v.connect(g.extra); n.start(t0); n.stop(tD + 0.05); n.onended = () => v.disconnect();
      if (g.worklet && opts.rolls !== false) {
        const steps = beats >= 8 ? [[4, 0.5], [2, 0.25], [1, 0.125], [0.5, 0.0625]] : [[2, 0.25], [1, 0.125], [0.5, 0.0625]];
        for (const [before, len] of steps) if (tD - before * P > ctx.currentTime + 0.05) this.wk({ type: 'roll', seconds: P * len, at: tD - before * P, tag: 'build' });
        this.wk({ type: 'slipOff', at: tD, tag: 'build' });
      }
      const hits = opts.impact !== false ? [this.hit('boom', tD, 0.9, g.extra), this.hit('crash', tD, 0.8, g.extra)] : [];
      const dropEpoch = this.ctxToEpoch(tD);
      this.building = { dropEpoch, noise: n, hits };
      clearTimeout(this.buildTimer); this.buildTimer = setTimeout(() => { this.building = null; this.report(true); }, Math.max(0, (tD - ctx.currentTime) * 1000 + 120));
      this.report(true);
      return dropEpoch;
    },
    // one-shot performance pads, each landing on the beat grid (researched from DJM Beat FX / Release FX,
    // Engine DJ Main FX, Traktor): they end on the next bar line so the music comes back on the one
    pad(kind) {
      const g = this.g; if (!g) return null;
      const gr = this.grid(), ctx = g.ctx, P = gr ? gr.periodMs / 1000 : this.beatSec(), nowT = ctx.currentTime;
      const barAfter = (beats) => { // ctx time of the first bar line at least `beats` beats from now
        const e = now() + beats * P * 1000;
        if (!gr) return this.epochToCtx(e);
        const bar = 4 * gr.periodMs; return this.epochToCtx(gr.downbeatEpoch + Math.ceil((e - gr.downbeatEpoch) / bar) * bar);
      };
      const beatAfter = (ms) => { const e = now() + ms; if (!gr) return this.epochToCtx(e); return this.epochToCtx(gr.downbeatEpoch + Math.ceil((e - gr.downbeatEpoch) / gr.periodMs) * gr.periodMs); };
      const pg = g.pad.gain, hp = g.bHP.frequency, ramp = 0.004;
      this.cancelBuild(true); this.cancelPad();
      let tD, cleanup = [], after = [];
      if (kind === 'echoout') {
        // echo out: the beat that's playing echoes away (1/2-beat, darkening), the track drops out, back on the one
        const t1 = beatAfter(120); tD = barAfter((t1 - nowT) / P + 2);
        hold(g.uDelay.delayTime, nowT); g.uDelay.delayTime.setValueAtTime(clamp(P / 2, 0.05, 3.9), t1 - 0.01);
        hold(g.uFb.gain, nowT); g.uFb.gain.setValueAtTime(0.68, t1 - 0.01);
        hold(g.uSend.gain, nowT); g.uSend.gain.setValueAtTime(0, t1 - 0.01); g.uSend.gain.linearRampToValueAtTime(0.9, t1); g.uSend.gain.setValueAtTime(0.9, t1 + P); g.uSend.gain.linearRampToValueAtTime(0, t1 + P + 0.01);
        hold(pg, nowT); pg.setValueAtTime(1, t1 + P - ramp); pg.linearRampToValueAtTime(0, t1 + P); pg.setValueAtTime(0, tD - ramp); pg.linearRampToValueAtTime(1, tD);
        after.push(() => this.setFx('echo', !!this.fx.echo));
        cleanup.push(() => this.hit('kick', tD, 0.8, g.extra));
      } else if (kind === 'backspin') {
        // backspin: the record is thrown backwards and slows to a stop, then the track drops back on the one
        const t1 = beatAfter(120); tD = barAfter((t1 - nowT) / P + 1.5);
        if (!g.worklet) return null;
        this.wk({ type: 'spin', seconds: 3, speed: 3.2, halfLife: Math.min(0.22, P * 0.45), at: t1, tag: 'pad' });
        this.wk({ type: 'slipOff', at: tD, tag: 'pad' });
        hold(g.uSend.gain, nowT); g.uDelay.delayTime.setValueAtTime(clamp(P / 2, 0.05, 3.9), t1); g.uSend.gain.setValueAtTime(0.5, t1); g.uSend.gain.setValueAtTime(0, t1 + P);
        after.push(() => this.setFx('echo', !!this.fx.echo));
        cleanup.push(() => this.hit('boom', tD, 0.8, g.extra));
      } else if (kind === 'bassdrop') {
        // bass kill over the last beat of the bar, then the bass slams back with a sub boom on the one
        tD = barAfter(1.2); const t0 = tD - P;
        hold(hp, nowT); hp.setValueAtTime(10, t0); hp.exponentialRampToValueAtTime(300, t0 + P * 0.5); hp.setValueAtTime(300, tD - 0.005); hp.setValueAtTime(10, tD);
        cleanup.push(() => this.hit('boom', tD, 1, g.extra), () => this.hit('kick', tD, 0.9, g.extra));
      } else if (kind === 'swell') {
        // reverb swell: a wash grows over 2 bars as the low end thins, then everything goes dry on the one
        tD = barAfter(8); const t0 = tD - 8 * P;
        this.ensureVerb();
        hold(g.uVerb.gain, nowT); g.uVerb.gain.setValueAtTime(0.0001, t0); g.uVerb.gain.exponentialRampToValueAtTime(0.9, tD - 0.02); g.uVerb.gain.setValueAtTime(0, tD);
        hold(hp, nowT); hp.setValueAtTime(10, t0); hp.exponentialRampToValueAtTime(400, tD - 0.02); hp.setValueAtTime(10, tD);
        hold(pg, nowT); pg.setValueAtTime(1, tD - P); pg.linearRampToValueAtTime(0.35, tD - 0.01); pg.setValueAtTime(1, tD);
        after.push(() => this.setFx('reverb', !!this.fx.reverb));
        cleanup.push(() => this.hit('crash', tD, 0.7, g.extra));
      } else if (kind === 'stutter') {
        // stutter build: the track chops in time, faster and faster (1/8 -> 1/16 -> 1/32), released on the one
        tD = barAfter(8); const t0 = tD - 8 * P;
        hold(pg, nowT);
        for (const [from, to, div] of [[0, 4, 2], [4, 6, 4], [6, 8, 8]]) {
          const step = P / div;
          for (let t = t0 + from * P; t < t0 + to * P - 1e-4; t += step) { pg.setValueAtTime(1, t); pg.setValueAtTime(1, t + step * 0.7 - ramp); pg.linearRampToValueAtTime(0, t + step * 0.7); pg.setValueAtTime(0, t + step - ramp); pg.linearRampToValueAtTime(1, t + step); }
        }
        pg.setValueAtTime(1, tD);
        hold(hp, nowT); hp.setValueAtTime(10, t0 + 4 * P); hp.exponentialRampToValueAtTime(500, tD - 0.02); hp.setValueAtTime(10, tD);
        cleanup.push(() => this.hit('crash', tD, 0.7, g.extra), () => this.hit('boom', tD, 0.8, g.extra));
      } else if (kind === 'helix') {
        // helix rise: one beat is frozen and looped while its speed (and pitch) climbs an octave into the drop
        if (!g.worklet) return null;
        tD = barAfter(4); const t0 = tD - 2 * P;
        this.wk({ type: 'helix', seconds: P, toRate: 2, rampSec: 2 * P, at: t0, tag: 'pad' });
        this.wk({ type: 'slipOff', at: tD, tag: 'pad' });
        cleanup.push(() => this.hit('crash', tD, 0.8, g.extra), () => this.hit('boom', tD, 0.8, g.extra));
      } else if (kind === 'reverse') {
        // reverse: the last beat plays backwards into the one (classic vinyl rewind feel without the stop)
        if (!g.worklet) return null;
        tD = barAfter(1.5); const t0 = tD - P;
        this.wk({ type: 'reverse', seconds: P, at: t0, tag: 'pad' });
        this.wk({ type: 'slipOff', at: tD, tag: 'pad' });
        cleanup.push(() => this.hit('crash', tD, 0.6, g.extra));
      } else return null;
      const hits = []; for (const f of cleanup) { const r = f(); if (r) hits.push(r); }
      this.padding = { kind, until: this.ctxToEpoch(tD), hits };
      clearTimeout(this.padTimer); this.padTimer = setTimeout(() => { this.padding = null; for (const f of after) f(); this.report(true); }, Math.max(0, (tD - ctx.currentTime) * 1000 + 150));
      this.report(true);
      return this.ctxToEpoch(tD);
    },
    cancelPad() {
      const g = this.g, p = this.padding; clearTimeout(this.padTimer);
      if (!g || !p) return;
      this.padding = null;
      for (const x of p.hits || []) { try { x.stop(); } catch { /* */ } }
      this.wk({ type: 'clearQueue', tag: 'pad' }); this.wk({ type: 'slipOff' });
      const t = g.ctx.currentTime;
      for (const prm of [g.pad.gain]) { hold(prm, t); prm.setTargetAtTime(1, t, 0.01); }
      hold(g.bHP.frequency, t); g.bHP.frequency.setTargetAtTime(10, t, 0.03);
      hold(g.uSend.gain, t); hold(g.uVerb.gain, t); hold(g.uFb.gain, t);
      this.setFx('echo', !!this.fx.echo); this.setFx('reverb', !!this.fx.reverb);
      this.report(true);
    },
    cancelBuild(quiet) {
      const g = this.g, b = this.building; clearTimeout(this.buildTimer);
      if (!g || !b) return;
      this.building = null;
      for (const x of [b.noise, ...(b.hits || [])]) { try { x.stop(); } catch { /* */ } }
      this.wk({ type: 'clearQueue', tag: 'build' }); this.wk({ type: 'slipOff' });
      const t = g.ctx.currentTime; hold(g.bHP.frequency, t); g.bHP.frequency.setTargetAtTime(10, t, 0.05);
      if (!quiet) this.report(true);
    },
    // drum machine: plays on this deck's beat grid, so it stays glued to the song
    setDrums(pattern) {
      this.drumPattern = pattern || 'off';
      clearInterval(this.drumTimer); this.drumTimer = null; this.drumNext = 0;
      if (this.g) { const t = this.g.ctx.currentTime; hold(this.g.drumBus.gain, t); this.g.drumBus.gain.setTargetAtTime(this.drumPattern === 'off' ? 0 : 0.8, t, 0.01); } // hits already scheduled go silent
      if (this.drumPattern !== 'off') { this.drumTimer = setInterval(() => this.drumTick(), 300); this.drumTick(); }
      this.report(true);
    },
    drumTick() {
      const g = this.g, gr = this.grid(), el = this.el;
      if (!g || !gr || gr.conf < 0.25 || !el || el.paused) { this.drumNext = 0; return; }
      const PAT = {
        four: { kick: [0, 4, 8, 12], hat: [2, 6, 10, 14], clap: [4, 12] },
        hats: { hat: [0, 2, 4, 6, 8, 10, 12, 14], open: [14] },
        claps: { clap: [4, 12] },
        break: { kick: [0, 7, 10], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14] },
        trap: { kick: [0, 6, 10], clap: [8], hat: [0, 2, 3, 4, 6, 8, 10, 11, 12, 13, 14, 15] },
      }[this.drumPattern]; if (!PAT) return;
      const step = gr.periodMs / 4, e = now(), horizon = e + 1200;
      let k = Math.ceil((Math.max(e + 40, this.drumNext) - gr.downbeatEpoch) / step);
      for (; gr.downbeatEpoch + k * step < horizon; k++) {
        const at = gr.downbeatEpoch + k * step, t = this.epochToCtx(at), i = ((k % 16) + 16) % 16;
        if (t < g.ctx.currentTime + 0.01) continue;
        for (const kind of Object.keys(PAT)) if (PAT[kind].includes(i)) this.hit(kind, t, kind === 'hat' && i % 4 !== 2 ? 0.6 : 1);
        this.drumNext = at + step * 0.5;
      }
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
      if (s === 'mashup' && dir === 'out') { this.premute = false; return; } // the playing song stays
      if (dir === 'in') {
        if (s === 'mashup') {
          at(g.dry.gain, t0 - 0.002, 0); curve(g.dry.gain, t0, 4 * P, true);
        } else if (s === 'drop') { // its build-up plays under the old song, without bass; the bass hits on the drop
          const tD = t0 + T;
          at(g.dry.gain, t0 - 0.002, 0); curve(g.dry.gain, t0, T * 0.5, true);
          at(lo, t0, 0); at(lo, tD - 0.012, 0); lin(lo, tD, 1);
          at(mid, t0, 0.7); lin(mid, tD - 0.02, 0.9); lin(mid, tD, 1);
          at(hi, t0, 0.5); lin(hi, tD - 0.02, 0.85); lin(hi, tD, 1);
        } else if (s === 'blend') {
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
        if (s === 'drop') { // old song builds up (riser, rolls, rising filter) and leaves exactly on the new drop
          const tD = t0 + T, bb = Math.min(8, c.beats);
          at(hi, t0, 1); lin(hi, tD - bb * P, 0.7);
          at(g.dry.gain, tD - 0.012, 1); lin(g.dry.gain, tD, 0);
          at(lo, tD - bb * P, 1); lin(lo, tD - 2 * P, 0.5); at(lo, tD - 0.012, 0.5); lin(lo, tD, 0);
          this.build(bb, { dropEpoch: c.startEpoch + c.beats * c.beatMs, keepBass: true, impact: true });
        } else if (s === 'blend') {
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
      if (c.style === 'mashup' && c.dir === 'out') return;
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
      this.cancelBuild(true);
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
      clearTimeout(this.fadePauseTimer);
      if (off()) return { ok: false, reason: 'off', mixIn: el ? el.currentTime : 0 };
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

    // prepare a queued track: beat + key (scan) and then the whole song at 8x, muted, for intro/drops/outro
    async prep() {
      const el = this.el, gen = this.gen;
      if (off()) return { ok: false, reason: 'off' };
      if (!el) return { ok: false, reason: 'no track' };
      if (!el.paused) return { ok: false, reason: 'playing' };
      const q = await this.scan();
      if (this.cancelled(gen) || !q.ok || !q.gridMedia) return { ...q, structure: null };
      const dur = el.duration;
      if (!isFinite(dur) || dur < 60 || dur > 1500) return { ...q, structure: null };
      let structure = null;
      this.scanning = true; this.prepPct = 0; this.report(true);
      try {
        this.setDry(0, 0); this.premute = true;
        await seekTo(el, 0);
        if (this.cancelled(gen)) return { ...q, structure: null };
        this.speed = 8; this.setRate(8); el.preservesPitch = false; this.an.reset(); this.sOff = []; this.structRec = [];
        try { await el.play(); } catch { return { ...q, structure: null }; }
        const t0 = now(), limit = (dur / 8) * 1000 * 3 + 15000;
        // timers are slowed down in hidden tabs; media 'timeupdate' events are not
        const tick = () => new Promise((r) => { const f = () => { el.removeEventListener('timeupdate', f); clearTimeout(to); r(); }; const to = setTimeout(f, 250); el.addEventListener('timeupdate', f); });
        while (el.currentTime < dur - 3 && !el.ended && now() - t0 < limit) {
          await tick();
          if (this.cancelled(gen)) break;
          this.prepPct = el.currentTime / dur;
          if (now() - (this.lastPrepReport || 0) > 1000) { this.lastPrepReport = now(); this.report(true); }
          if (el.paused && !el.ended) await el.play().catch(() => {});
        }
        el.pause();
        if (!this.cancelled(gen)) structure = DSP.analyzeStructure(this.structRec, { downbeat: q.gridMedia.downbeat, period: q.gridMedia.period }, dur);
        this.structRec = null;
        // intros are often just drums: read the key again where the full song plays (the first drop)
        const full = structure && structure.drops.length ? structure.drops[0].t : null;
        if (full != null && !this.cancelled(gen)) {
          this.speed = 1; this.setRate(1);
          const w = await this.scanWindow(full + 0.5, 7, gen);
          if (w && !this.cancelled(gen)) {
            const k = DSP.estimateKey(w.chroma, w.bass); if (k) q.key = pickKey(k);
            // this window's beat grid is exact around the drop: put every drop on it, and use its tempo
            const T = w.tempo;
            const P = T && T.periodMedia, snap = (t) => T.downbeatMedia + Math.round((t - T.downbeatMedia) / P) * P;
            // trust it only when it agrees with the whole-song read (a short window can get the beat phase wrong)
            const agrees = T && T.confidence > 0.4 && Math.abs(P / q.gridMedia.period - 1) < 0.03 && structure.drops.every((d) => Math.abs(snap(d.t) - d.t) < 0.3 * P);
            if (agrees) {
              for (const d of structure.drops) { d.t = Math.round(snap(d.t) * 1000) / 1000; if (d.buildStart != null) d.buildStart = Math.round(snap(d.buildStart) * 1000) / 1000; }
              structure.period = P; q.bpm = T.bpm; q.gridMedia = { downbeat: structure.drops[0].t, period: P };
            }
          }
        }
      } finally {
        // a cancel already put the element back (and a new mix may own it now): don't touch it then
        if (!this.cancelled(gen)) { this.structRec = null; this.speed = 1; this.setRate(1); el.preservesPitch = true; this.scanning = false; this.prepPct = null; }
      }
      if (this.cancelled(gen)) return { ok: false, reason: 'cancelled' };
      if (q.key) { this.key = DSP.makeKey(q.key.tonic, q.key.mode); this.keyFromScan = true; }
      await seekTo(el, q.mixIn);
      this.structure = structure;
      this.report(true);
      return { ...q, structure };
    },
    // seek to a cue and wait there, paused and muted (a prepared track needs no new scan)
    async cue(mediaTime) {
      const el = this.el; if (!el || off()) return { ok: false };
      clearTimeout(this.fadePauseTimer);
      if (!this.g) { this.premute = true; await this.attach(el); }
      this.premute = true; this.setDry(0, 0);
      if (!el.paused) el.pause();
      await seekTo(el, mediaTime);
      return { ok: true, at: el.currentTime };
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
      if (gen != null && this.cancelled(gen)) return null;
      this.setDry(0, 0);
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
      if (off()) { send({ type: 'startFailed', reason: 'that tab is switched off or ignored' }); return; }
      const gen = this.gen;
      clearTimeout(this.fadePauseTimer);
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
        case 'id': myId = m.id; if (m.world) world = m.world; this.ignored = !!m.ignored; knowWorld(); break;
        case 'ignore': this.ignored = !!m.on; if (m.on) { this.clearFx(); this.roll(0); this.setVocal('off'); this.setDrums('off'); this.cancelBuild(); } this.report(true); break;
        case 'world': world = m.world; break;
        case 'role':
          clearTimeout(this.rolePending);
          this.role = m.role;
          if (m.role === 'master' || m.role === 'solo') { if (this.premute) this.unmute(); }
          if (m.role === 'idle') { this.follow = null; }
          break;
        case 'scan': this.scan().then((r) => send({ type: 'scanResult', reqId: m.reqId, ...r })).catch((e) => send({ type: 'scanResult', reqId: m.reqId, ok: false, reason: String(e) })); break;
        case 'startAt': this.startAt(m); break;
        case 'prep': this.prep().then((r) => send({ type: 'scanResult', reqId: m.reqId, ...r })).catch((e) => send({ type: 'scanResult', reqId: m.reqId, ok: false, reason: String(e) })); break;
        case 'cancelPrep':
          if (this.scanning && this.role !== 'in') {
            this.gen++; const el = this.el;
            this.structRec = null; this.scanning = false; this.prepPct = null; this.speed = 1;
            if (el) { el.pause(); this.setRate(1); el.preservesPitch = true; }
            toast('', -1); this.report(true);
          }
          break;
        case 'neutral': this.neutral(); break;
        case 'cue': this.cue(m.mediaTime).then((r) => send({ type: 'scanResult', reqId: m.reqId, ...r })); break;
        case 'automate': this.automate(m); break;
        case 'follow': this.follow = m.grid; if (m.reset) this.pllI = 0; if (m.snap) { this.snapAfter = now() + 4.8 * m.grid.periodMs + 300; this.setRate(this.baseRate, true); } break;
        case 'unfollow': this.follow = null; this.setRate(this.baseRate * (1 + this.pllI)); break;
        case 'finishOut':
          this.gen++; this.clearPerf();
          if (this.el) this.el.pause();
          setTimeout(() => { this.resetAuto(); this.setShift(0); this.setRate(1); this.setTrim(0); this.role = 'idle'; this.follow = null; this.report(true); }, 80);
          break;
        case 'abortIn': {
          this.gen++; this.follow = null; this.role = 'idle'; toast('', -1);
          const el = this.el; this.clearPerf();
          if (m.fade && el && !el.paused) { this.fadeOutPause(0.8); break; }
          this.resetAuto(); this.setShift(0);
          if (el && !el.paused) el.pause();
          if (el && this.speed !== 1) { this.speed = 1; this.setRate(1); el.preservesPitch = true; }
          break;
        }
        case 'settle': this.settle(); break;
        case 'settleOut': this.gen++; this.role = 'idle'; this.follow = null; this.settle(); this.report(true); break;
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
        case 'fx': this.setFx(m.name, m.on); break;
        case 'clearFx': this.clearFx(); this.roll(0); this.setVocal('off'); break;
        case 'roll': this.roll(m.beats); break;
        case 'scratch': this.scratch(m.on); break;
        case 'scratchMove': this.wk({ type: 'scratchMove', offset: m.offset }); break;
        case 'scratchHold': if (m.on) { if (this.wk({ type: 'scratchStart', seconds: 3 })) this.scratching = true; } else this.scratch(false); break;
        case 'vocal': if (m.at && this.g) { if (this.wk({ type: 'vocal', mode: m.mode, at: this.epochToCtx(m.at) })) this.vocal = m.mode; } else this.setVocal(m.mode); break;
        case 'brake': this.brake(); break;
        case 'pad': this.pad(m.kind); break;
        case 'cancelPad': this.cancelPad(); break;
        case 'build': { const d = this.build(m.beats || 8, m); if (m.reqId) send({ type: 'buildResult', reqId: m.reqId, dropEpoch: d }); break; }
        case 'cancelBuild': this.cancelBuild(); break;
        case 'drums': this.setDrums(m.pattern); break;
        case 'hit': if (this.g) this.hit(m.kind, this.g.ctx.currentTime + 0.01, 1); break;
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
      const on = !off() && this.mode === 'full' && world.softStop && world.softStop !== 'off' && !this.scanning && this.role !== 'in' && !world.mixing && !el.paused && !isAd();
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
        semis: this.semis, mode: this.mode, ignored: !!this.ignored, shortForm: shortForm(), canShift: !!(this.g && this.g.canShift), role: this.role, scanning: this.scanning, ad: isAd(), level,
        grid, key: k && pickKey(k), heardKey: k && pickKey(DSP.transpose(k, this.semis)), loudDb: this.an ? this.an.loudnessDb() : null,
        trimDb: this.trimDb, user: this.user, wave, fx: this.fx, vocal: this.vocal, drums: this.drumPattern, rolling: this.rolling, scratching: this.scratching, building: this.building ? this.building.dropEpoch : null, padding: this.padding ? this.padding.kind : null, prepPct: this.prepPct, hasStructure: !!this.structure, phaseErrMs: this.follow ? this.lastPhaseErrMs : null, analysedSec: this.an ? this.an.seconds() : 0,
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
    const el = e.target; if (!isMedia(el) || shortForm()) return;
    const go = () => {
      if (off() && !deck.g) return; // never hook into the page while switched off
      if (el === deck.el || audible(el)) deck.onPlay(el);
    };
    if (worldKnown) return go();
    // just loaded: wait (briefly) to learn whether Ralp DJ is on and this tab isn't ignored
    connect(); new Promise((r) => { worldWait = r; setTimeout(r, 1500); }).then(() => { if (worldKnown && !el.paused) go(); });
  }, true);
  // a muted clip the user unmutes becomes a real track
  document.addEventListener('volumechange', (e) => {
    const el = e.target; if (!isMedia(el) || el === deck.el || el.paused || deck.scanning || off()) return;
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
      if (type === 'emptied' && !deck.scanning) deck.structure = null;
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
    if (ms < 0 && !toastEl) return;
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
    if (ms < 0) toastEl.classList.remove('on');
  }
})();
