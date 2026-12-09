/*
 * Ralp DJ: audio analysis core.
 *   - onset envelope (spectral flux) -> tempo (autocorrelation + comb refine) -> beat grid + downbeat guess
 *   - chromagram -> musical key (Krumhansl-Kessler + Temperley profiles) -> Camelot code
 *   - harmonic mixing rules (Camelot wheel)
 * Plain script: defines globalThis.RalpDSP (content script) and module.exports (Node tests).
 */
(function (root) {
  'use strict';

  // ---------- FFT (radix-2, magnitude only) ----------
  function makeFFT(n) {
    const levels = Math.round(Math.log2(n));
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = Math.sin(2 * Math.PI * i / n); }
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) { let x = i, y = 0; for (let j = 0; j < levels; j++) { y = (y << 1) | (x & 1); x >>>= 1; } rev[i] = y; }
    const re = new Float64Array(n), im = new Float64Array(n);
    return function magnitudes(input, out) {
      for (let i = 0; i < n; i++) { re[rev[i]] = input[i]; im[rev[i]] = 0; }
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1, step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let j = i, k = 0; j < i + half; j++, k += step) {
            const l = j + half;
            const tre = re[l] * cos[k] + im[l] * sin[k];
            const tim = im[l] * cos[k] - re[l] * sin[k];
            re[l] = re[j] - tre; im[l] = im[j] - tim; re[j] += tre; im[j] += tim;
          }
        }
      }
      for (let i = 0; i < n / 2; i++) out[i] = Math.sqrt(re[i] * re[i] + im[i] * im[i]);
      return out;
    };
  }
  const hann = (n) => { const w = new Float64Array(n); for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n); return w; };

  // ---------- keys / Camelot ----------
  const NOTE = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
  // Krumhansl-Kessler probe-tone profiles and Temperley (Kostka-Payne) profiles, averaged after normalising.
  const KK_MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const KK_MIN = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  const TP_MAJ = [0.748, 0.060, 0.488, 0.082, 0.670, 0.460, 0.096, 0.715, 0.104, 0.366, 0.057, 0.400];
  const TP_MIN = [0.712, 0.084, 0.474, 0.618, 0.049, 0.460, 0.105, 0.747, 0.404, 0.067, 0.133, 0.330];
  const norm = (a) => { const s = a.reduce((x, y) => x + y, 0); return a.map((v) => v / s); };
  const PROF_MAJ = norm(KK_MAJ).map((v, i) => v + norm(TP_MAJ)[i]);
  const PROF_MIN = norm(KK_MIN).map((v, i) => v + norm(TP_MIN)[i]);

  function pearson(a, b) {
    const n = a.length; let ma = 0, mb = 0;
    for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
    ma /= n; mb /= n;
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; num += x * y; da += x * x; db += y * y; }
    return da && db ? num / Math.sqrt(da * db) : 0;
  }

  /** Key object from tonic pitch class (0=C) and mode ('maj'|'min'). */
  function makeKey(tonic, mode) {
    tonic = ((tonic % 12) + 12) % 12;
    // Camelot: majors are "B", minors "A"; a minor key shares its number with its relative major (tonic + 3).
    const majorTonic = mode === 'maj' ? tonic : (tonic + 3) % 12;
    const num = ((majorTonic * 7) % 12 + 7) % 12 + 1; // C major -> 8B, A minor -> 8A
    const letter = mode === 'maj' ? 'B' : 'A';
    return { tonic, mode, num, letter, camelot: num + letter, name: NOTE[tonic] + (mode === 'maj' ? ' major' : ' minor'), short: NOTE[tonic] + (mode === 'maj' ? '' : 'm') };
  }

  function estimateKey(chroma, bass) {
    let total = 0; for (let i = 0; i < 12; i++) total += chroma[i];
    if (!(total > 0)) return null;
    const scores = [];
    for (let t = 0; t < 12; t++) {
      const rot = (p) => { const r = new Array(12); for (let i = 0; i < 12; i++) r[(i + t) % 12] = p[i]; return r; };
      scores.push({ tonic: t, mode: 'maj', r: pearson(chroma, rot(PROF_MAJ)) });
      scores.push({ tonic: t, mode: 'min', r: pearson(chroma, rot(PROF_MIN)) });
    }
    // bass support: songs tend to resolve their bass line on the tonic (and fifth)
    if (bass) {
      let bmax = 0; const bs = [];
      for (let t = 0; t < 12; t++) { bs[t] = bass[t] + 0.5 * bass[(t + 7) % 12]; bmax = Math.max(bmax, bs[t]); }
      if (bmax > 0) for (const x of scores) x.r += 0.12 * (bs[x.tonic] / bmax);
    }
    scores.sort((a, b) => b.r - a.r);
    const best = scores[0], second = scores[1];
    let key = makeKey(best.tonic, best.mode);
    // A key and its relative major/minor use the same notes; the bass usually sits on the real tonic.
    const relK = relativeOf(key);
    const relScore = scores.find((x) => x.tonic === relK.tonic && x.mode === relK.mode);
    if (bass && relScore && best.r - relScore.r < 0.15) {
      let bt = 0; for (let i = 0; i < 12; i++) bt += bass[i];
      if (bt > 0 && bass[relK.tonic] > bass[key.tonic] * 1.15) key = relK;
    }
    // Relative major/minor share all seven notes, so a close second that is the relative key is not "uncertain".
    const isPair = (x) => (x.tonic === key.tonic && x.mode === key.mode) || (x.tonic === relativeOf(key).tonic && x.mode === relativeOf(key).mode);
    const next = scores.find((x) => !isPair(x));
    key.confidence = Math.max(0, Math.min(1, (best.r - next.r) * 6 + (best.r - 0.5)));
    key.r = best.r;
    return key;
  }

  function relativeOf(k) { return k.mode === 'maj' ? makeKey(k.tonic + 9, 'min') : makeKey(k.tonic + 3, 'maj'); }
  function transpose(k, semis) { return makeKey(k.tonic + semis, k.mode); }

  /**
   * Harmonic-mixing compatibility on the Camelot wheel.
   * perfect: same key; relative: same number, other letter (e.g. C minor 5A <-> E♭ major 5B, same notes);
   * adjacent: ±1 same letter (one fifth away, 6 of 7 notes shared); boost: +2 same letter or the
   * "diagonal" (+1 number & letter swap) moves DJs use for energy; clash: anything else.
   */
  function compat(a, b) {
    if (!a || !b) return { kind: 'unknown', score: 0.5, label: 'key unknown' };
    const d = ((b.num - a.num) % 12 + 12) % 12; // steps clockwise from a to b
    if (a.letter === b.letter) {
      if (d === 0) return { kind: 'perfect', score: 1, label: 'same key' };
      if (d === 1 || d === 11) return { kind: 'adjacent', score: 0.9, label: d === 1 ? '+1 on the wheel' : '−1 on the wheel' };
      if (d === 2) return { kind: 'boost', score: 0.6, label: 'energy boost (+2)' };
    } else {
      if (d === 0) return { kind: 'relative', score: 0.95, label: 'relative major/minor (same notes)' };
      if ((a.letter === 'A' && d === 1) || (a.letter === 'B' && d === 11)) return { kind: 'diagonal', score: 0.6, label: 'diagonal mix' };
    }
    return { kind: 'clash', score: 0, label: 'keys clash' };
  }

  /**
   * Smallest pitch shift (semitones) to apply to the incoming track so it sits well with the playing one.
   * Returns 0 when it already fits (incl. relative keys). Only safe moves (perfect/relative/adjacent) count as fixed.
   */
  function bestShift(playing, incoming, maxShift = 2) {
    if (!playing || !incoming) return { semis: 0, result: compat(playing, incoming) };
    const order = [0];
    for (let s = 1; s <= maxShift; s++) order.push(s, -s);
    const good = (c) => c.kind === 'perfect' || c.kind === 'relative' || c.kind === 'adjacent';
    for (const s of order) {
      const c = compat(playing, transpose(incoming, s));
      if (good(c)) return { semis: s, result: c, key: transpose(incoming, s) };
    }
    return { semis: 0, result: compat(playing, incoming), key: incoming };
  }

  // ---------- tempo ----------
  function foldBpm(bpm, lo = 75, hi = 180) { while (bpm < lo) bpm *= 2; while (bpm >= hi) bpm /= 2; return bpm; }

  function interp(arr, x) {
    const i = Math.floor(x); if (i < 0 || i + 1 >= arr.length) return 0;
    const f = x - i; return arr[i] * (1 - f) + arr[i + 1] * f;
  }

  /** Normalised onset curve: subtract a local mean, keep the positive part. */
  function prepEnvelope(env, fps) {
    const n = env.length, w = Math.max(3, Math.round(fps * 0.3));
    const out = new Float64Array(n);
    let acc = 0; const q = [];
    for (let i = 0; i < n + w; i++) {
      if (i < n) { acc += env[i]; q.push(env[i]); }
      if (q.length > 2 * w + 1) acc -= q.shift();
      const c = i - w;
      if (c >= 0 && c < n) out[c] = Math.max(0, env[c] - acc / q.length);
    }
    // light smoothing so a beat landing between frames still scores
    const sm = new Float64Array(n);
    for (let i = 0; i < n; i++) sm[i] = 0.25 * (out[i - 1] || 0) + 0.5 * out[i] + 0.25 * (out[i + 1] || 0);
    return sm;
  }

  /** Best phase (frames) for a given period, plus comb strength ratio. */
  function combPhase(e, period) {
    const n = e.length; let best = -1, bestPhi = 0, sum = 0, cnt = 0;
    const step = Math.max(0.25, period / 160);
    for (let phi = 0; phi < period; phi += step) {
      let s = 0, k = 0;
      for (let x = phi; x < n - 1; x += period) { s += interp(e, x); k++; }
      s /= Math.max(1, k);
      sum += s; cnt++;
      if (s > best) { best = s; bestPhi = phi; }
    }
    return { phase: bestPhi, score: best, mean: sum / Math.max(1, cnt) };
  }

  /**
   * Tempo + beat phase from an onset envelope.
   * @returns {bpm, period (frames), phase (frames from env start), confidence 0..1} or null
   */
  function estimateTempo(env, fps, opts = {}) {
    const n = env.length;
    if (n < fps * 4) return null;
    const e = prepEnvelope(env, fps);
    let energy = 0; for (let i = 0; i < n; i++) energy += e[i] * e[i];
    if (!(energy > 1e-12)) return null;
    const minBpm = opts.minBpm || 55, maxBpm = opts.maxBpm || 230;
    const minLag = Math.floor(60 * fps / maxBpm), maxLag = Math.min(Math.ceil(60 * fps / minBpm), Math.floor(n / 2));
    const ac = new Float64Array(2 * maxLag + 2);
    for (let L = 0; L < ac.length && L < n; L++) {
      let s = 0; for (let i = 0; i + L < n; i++) s += e[i] * e[i + L];
      ac[L] = s / (n - L);
    }
    const prior = (bpm) => Math.exp(-0.5 * Math.pow(Math.log2(bpm / (opts.centerBpm || 120)) / 1.0, 2));
    let bestL = -1, bestS = -Infinity;
    for (let L = minLag; L <= maxLag; L++) {
      // a real beat period also lines up at 2 beats and is not just an off-beat hi-hat
      const s = (ac[L] + 0.5 * (ac[2 * L] || 0)) * prior(60 * fps / L);
      if (ac[L] >= ac[L - 1] && ac[L] >= ac[L + 1] && s > bestS) { bestS = s; bestL = L; }
    }
    if (bestL < 0) return null;
    // parabolic peak refinement
    const a = ac[bestL - 1], b = ac[bestL], c = ac[bestL + 1];
    const den = a - 2 * b + c;
    let period = bestL + (den ? 0.5 * (a - c) / den : 0);
    // fine comb search ±2% for the period whose beats line up best across the whole window
    let bestP = period, best = combPhase(e, period);
    for (let p = period * 0.98; p <= period * 1.02; p += period * 0.0005) {
      const r = combPhase(e, p);
      if (r.score > best.score) { best = r; bestP = p; }
    }
    period = bestP;
    let bpm = 60 * fps / period;
    const folded = foldBpm(bpm, opts.foldLo || 75, opts.foldHi || 180);
    if (Math.abs(folded - bpm) > 1e-6) {
      const ratio = folded / bpm; period /= ratio; bpm = folded;
      best = combPhase(e, period);
    }
    const peak = best.score / Math.max(1e-12, best.mean);
    const acPeak = ac[Math.round(60 * fps / bpm)] / Math.max(1e-12, ac[0]);
    const confidence = Math.max(0, Math.min(1, 0.6 * (peak - 1.15) / 1.2 + 0.4 * Math.min(1, acPeak / 0.35)));
    return { bpm, period, phase: best.phase, confidence };
  }

  /** Which of 4 beats is "1": the beat class where low-end (kick/bass) onsets are strongest. */
  function downbeatIndex(lowEnv, phase, period) {
    const sums = [0, 0, 0, 0];
    let k = 0;
    for (let x = phase; x < lowEnv.length - 2; x += period, k++) {
      let m = 0; for (let d = -2; d <= 2; d++) m = Math.max(m, interp(lowEnv, x + d));
      sums[k % 4] += m;
    }
    let bi = 0; for (let i = 1; i < 4; i++) if (sums[i] > sums[bi]) bi = i;
    const sorted = [...sums].sort((a, b) => b - a);
    return { index: bi, confidence: sorted[0] > 0 ? Math.min(1, (sorted[0] - sorted[1]) / sorted[0] * 4) : 0 };
  }

  // ---------- streaming analyser ----------
  class Analyzer {
    constructor(sampleRate, opts = {}) {
      this.sr = sampleRate;
      this.N = sampleRate > 60000 ? 4096 : 2048;
      this.hop = this.N / 4;
      this.fps = sampleRate / this.hop;
      this.fft = makeFFT(this.N); this.win = hann(this.N);
      this.CN = sampleRate > 60000 ? 32768 : 16384; // long window for pitch resolution
      this.cfft = makeFFT(this.CN); this.cwin = hann(this.CN);
      this.maxFrames = Math.round((opts.maxSeconds || 24) * this.fps);
      this.chromaEvery = Math.max(1, Math.round(this.fps * 0.12));
      const binHz = sampleRate / this.N;
      this.lowBin = Math.max(2, Math.round(180 / binHz));
      this.midTop = Math.round(2500 / binHz);
      this.bandEdges = [Math.round(220 / binHz), Math.round(3200 / binHz)];
      this.topBin = Math.min(this.N / 2, Math.round(9000 / binHz));
      // chroma bin map (55 Hz .. 2.1 kHz)
      const cb = sampleRate / this.CN; this.cmap = [];
      for (let k = Math.ceil(55 / cb); k < Math.min(this.CN / 2, 2100 / cb); k++) {
        const midi = 69 + 12 * Math.log2(k * cb / 440);
        const near = Math.round(midi), d = midi - near;
        const w = Math.cos(Math.PI * d) ** 2;
        if (w > 0.25) this.cmap.push(k, ((near % 12) + 12) % 12, w);
      }
      this.bassTop = Math.round(140 / cb); // ~bass register (≤ C♯3)
      this.reset();
    }
    reset() {
      this.ring = new Float32Array(this.CN); this.rpos = 0; this.filled = 0; this.sinceHop = 0;
      this.frame = new Float64Array(this.N); this.mag = new Float64Array(this.N / 2); this.prevLog = new Float64Array(this.N / 2);
      this.cframe = new Float64Array(this.CN); this.cmag = new Float64Array(this.CN / 2);
      this.onset = []; this.lowOnset = []; this.bands = []; this.t0 = null; this.frames = 0;
      this.chroma = new Float64Array(12); this.bassChroma = new Float64Array(12); this.chromaFrames = 0; this.speed = 1;
      this.ms = 0; this.msN = 0; this.firstSoundTime = null; this.expectNext = null; this.lastTime = null;
      this.waveOut = [];
    }
    /** Push mono samples; startTime is the time (s) of samples[0] on the caller's clock. */
    push(samples, startTime) {
      if (this.expectNext != null && Math.abs(startTime - this.expectNext) > 0.05) this.reset(); // gap / seek
      this.expectNext = startTime + samples.length / this.sr;
      for (let i = 0; i < samples.length; i++) {
        const x = samples[i];
        this.ring[this.rpos] = x; this.rpos = (this.rpos + 1) % this.CN; if (this.filled < this.CN) this.filled++;
        this.ms = this.ms * 0.99995 + x * x * 0.00005; this.msN++;
        if (++this.sinceHop >= this.hop && this.filled >= this.N) {
          this.sinceHop = 0;
          const t = startTime + (i + 1 - this.N / 2) / this.sr; // centre of the analysis window
          this._hop(t);
        }
      }
    }
    _hop(t) {
      const N = this.N, CN = this.CN;
      for (let i = 0; i < N; i++) this.frame[i] = this.ring[(this.rpos - N + i + CN) % CN] * this.win[i];
      this.fft(this.frame, this.mag);
      // spectral flux per band, averaged per bin so a bright hi-hat cannot drown the kick
      let fl = 0, fm = 0, fh = 0, b0 = 0, b1 = 0, b2 = 0;
      for (let k = 1; k < this.topBin; k++) {
        const m = this.mag[k], lg = Math.log1p(1000 * m), d = lg - this.prevLog[k];
        this.prevLog[k] = lg;
        if (d > 0) { if (k <= this.lowBin) fl += d; else if (k < this.midTop) fm += d; else fh += d; }
        const p = m * m;
        if (k < this.bandEdges[0]) b0 += p; else if (k < this.bandEdges[1]) b1 += p; else b2 += p;
      }
      const low = fl / this.lowBin, mid = fm / (this.midTop - this.lowBin - 1), high = fh / (this.topBin - this.midTop);
      const flux = 2 * low + 1.5 * mid + high;
      for (let k = this.topBin; k < N / 2; k++) { const m = this.mag[k]; b2 += m * m; }
      if (this.t0 == null) this.t0 = t;
      this.lastTime = t;
      this.onset.push(flux); this.lowOnset.push(low);
      const band = [Math.sqrt(b0), Math.sqrt(b1), Math.sqrt(b2)];
      this.bands.push(band); this.waveOut.push(band);
      if (this.onset.length > this.maxFrames) { const drop = this.onset.length - this.maxFrames; this.onset.splice(0, drop); this.lowOnset.splice(0, drop); this.bands.splice(0, drop); this.t0 += drop / this.fps; }
      if (this.firstSoundTime == null && b0 + b1 + b2 > 0.02) this.firstSoundTime = t;
      this.frames++;
      if (this.frames % this.chromaEvery === 0 && this.filled >= CN) this._chroma();
    }
    _chroma() {
      const CN = this.CN;
      let e = 0;
      for (let i = 0; i < CN; i++) { const v = this.ring[(this.rpos + i) % CN]; this.cframe[i] = v * this.cwin[i]; e += v * v; }
      if (e / CN < 1e-6) return; // silence
      this.cfft(this.cframe, this.cmag);
      const c = new Float64Array(12), b = new Float64Array(12); let s = 0, sb = 0;
      // keep only tonal peaks: subtract the local spectral floor (drums are broadband, notes are narrow)
      const M = this.cmag, W = 8;
      for (let j = 0; j < this.cmap.length; j += 3) {
        const k = this.cmap[j];
        let floor = 0; for (let d = -W; d <= W; d++) floor += M[k + d] || 0; floor /= 2 * W + 1;
        const peak = M[k] >= (M[k - 1] || 0) && M[k] >= (M[k + 1] || 0);
        const v = peak ? Math.sqrt(Math.max(0, M[k] - 1.5 * floor)) * this.cmap[j + 2] : 0;
        c[this.cmap[j + 1]] += v; s += v;
        if (k < this.bassTop * this.speed) { b[this.cmap[j + 1]] += v * v; sb += v * v; }
      }
      if (s <= 0) return;
      for (let i = 0; i < 12; i++) { this.chroma[i] += c[i] / s; if (sb > 0) this.bassChroma[i] += b[i] / sb; }
      this.chromaFrames++;
    }
    seconds() { return this.onset.length / this.fps; }
    loudnessDb() { return 10 * Math.log10(this.ms + 1e-12); }
    /** Tempo/grid on the last `windowSec` seconds. Times are on the push() clock. */
    tempo(windowSec, speed = 1) {
      const opts = { minBpm: 55 * speed, maxBpm: 230 * speed, centerBpm: 120 * speed, foldLo: 75 * speed, foldHi: 180 * speed };
      const n = Math.min(this.onset.length, Math.round((windowSec || 24) * this.fps));
      if (n < this.fps * 4) return null;
      const start = this.onset.length - n;
      const env = this.onset.slice(start), low = this.lowOnset.slice(start);
      const comb = env;
      const r = estimateTempo(comb, this.fps, opts);
      if (!r) return null;
      const db = downbeatIndex(prepEnvelope(low, this.fps), r.phase, r.period);
      const tStart = this.t0 + start / this.fps;
      const periodSec = r.period / this.fps;
      // latest beat inside the window (closest to "now" for extrapolation)
      const kLast = Math.floor((n - 1 - r.phase) / r.period);
      const anchor = tStart + (r.phase + kLast * r.period) / this.fps;
      const down = tStart + (r.phase + db.index * r.period) / this.fps;
      return { bpm: r.bpm / speed, observedBpm: r.bpm, periodSec, anchor, downbeat: down, firstBeat: tStart + r.phase / this.fps, confidence: r.confidence, downbeatConfidence: db.confidence, windowStart: tStart };
    }
    /** Beat phase for a known period (used by the phase-lock loop). */
    phaseFor(periodSec, windowSec) {
      const n = Math.min(this.onset.length, Math.round(windowSec * this.fps));
      if (n < periodSec * this.fps * 4) return null;
      const start = this.onset.length - n;
      const env = this.onset.slice(start);
      const e = prepEnvelope(env, this.fps);
      const r = combPhase(e, periodSec * this.fps);
      const tStart = this.t0 + start / this.fps;
      const kLast = Math.floor((n - 1 - r.phase) / (periodSec * this.fps));
      return { anchor: tStart + (r.phase + kLast * periodSec * this.fps) / this.fps, strength: r.score / Math.max(1e-12, r.mean) };
    }
    key() {
      if (this.chromaFrames < 8) return null;
      // at speed 2 without pitch-preserve the audio is an octave up: same pitch classes, bass band shifted
      return estimateKey(this.chroma, this.bassChroma);
    }
    takeWave() { const w = this.waveOut; this.waveOut = []; return w; }
  }

  // ---------- song structure (intro / build-ups / drops / breakdowns / outro) ----------
  // samples: [{t: media seconds, bass, mid}] (band power, any scale). grid: {downbeat, period} in media seconds.
  // Per beat energy -> "what changes here" score over 16/8/4/2-beat windows (rises only), the way DJ software
  // finds cue points; a drop is a big rise in bass and level, usually after a stretch with little bass (the build).
  function analyzeStructure(samples, grid, duration) {
    if (!samples || samples.length < 50 || !grid || !(grid.period > 0.2) || !(duration > 20)) return null;
    const P = grid.period, first = grid.downbeat - Math.ceil(grid.downbeat / P) * P;
    const nb = Math.floor((duration - first) / P);
    if (nb < 48) return null;
    const sb = new Float64Array(nb), sm = new Float64Array(nb), cnt = new Float64Array(nb);
    for (const x of samples) { const i = Math.floor((x.t - first) / P); if (i >= 0 && i < nb) { sb[i] += x.bass; sm[i] += x.mid; cnt[i]++; } }
    const db = (v) => 10 * Math.log10(v + 1e-10);
    const B = new Float64Array(nb), M = new Float64Array(nb), have = [];
    for (let i = 0; i < nb; i++) if (cnt[i]) { B[i] = db(sb[i] / cnt[i]); M[i] = db(sm[i] / cnt[i]); have.push(i); }
    if (have.length < nb * 0.6) return null;
    // fill gaps (stalls) from neighbours
    for (let i = 0, j = 0; i < nb; i++) if (!cnt[i]) { while (j < have.length - 1 && have[j + 1] < i) j++; const k = have[Math.min(j, have.length - 1)]; B[i] = B[k]; M[i] = M[k]; }
    const med = (a) => { const s = Array.from(a).sort((x, y) => x - y); return s[s.length >> 1]; };
    const loud = (a) => { const s = Array.from(a).sort((x, y) => x - y); return s[Math.floor(s.length * 0.75)]; };
    const refB = loud(B), refM = loud(M);
    const E = new Float64Array(nb); for (let i = 0; i < nb; i++) E[i] = 0.6 * Math.max(B[i] - refB, -30) + 0.4 * Math.max(M[i] - refM, -30);
    const mean = (a, i, j) => { i = Math.max(0, i); j = Math.min(nb, j); if (j <= i) return null; let s = 0; for (let k = i; k < j; k++) s += a[k]; return s / (j - i); };
    const downIdx = Math.round((grid.downbeat - first) / P) % 4;
    const full = (i) => mean(B, i, i + 8) > refB - 4; // bass present at about full level
    const bars = [];
    for (let i = downIdx; i < nb; i += 4) bars.push(i);
    // rise score at every bar start
    const score = new Float64Array(nb), fall = new Float64Array(nb);
    for (const i of bars) {
      let s = 0, f = 0;
      for (const w of [16, 8, 4, 2]) { const a = mean(E, i - w, i), b = mean(E, i, i + w); if (a != null && b != null) { if (b > a) s += (b - a) * (w >= 8 ? 1 : 0.5); else f += (a - b) * (w >= 8 ? 1 : 0.5); } }
      fall[i] = f;
      const preB = mean(B, i - 16, i), postB = mean(B, i, i + 16);
      if (preB != null && postB != null && preB < refB - 6 && postB > refB - 3) s *= 1.5; // a build without bass, then the bass hits
      score[i] = s;
    }
    const maxS = Math.max(...score);
    // drops: strong local peaks (32 beats apart at least) where the bass comes back
    const cand = bars.filter((i) => i >= 8 && score[i] >= Math.max(6, 0.45 * maxS) && full(i)).sort((a, b) => score[b] - score[a]);
    const drops = [];
    for (const i of cand) if (!drops.some((d) => Math.abs(d - i) < 32)) drops.push(i);
    drops.sort((a, b) => a - b);
    // the beat grid's bar line can be a beat off: put each drop on the beat where the bass actually comes in
    const dropScore = drops.map((d) => score[d]);
    for (let k = 0; k < drops.length; k++) {
      let best = drops[k], bj = -1e9;
      for (let j = drops[k] - 2; j <= drops[k] + 2; j++) { if (j < 2 || j >= nb) continue; const jump = B[j] - (B[j - 1] + B[j - 2]) / 2; if (jump > bj + 0.5) { bj = jump; best = j; } }
      drops[k] = best;
    }
    // build-up before each drop: the low-bass stretch just before it (at most 32 beats)
    // build-up: the part right before a drop where the bass is gone (a DJ's build is 8-16 beats, rarely more)
    const builds = drops.map((d) => { let s = d; while (s - 4 >= Math.max(0, d - 16) && mean(B, s - 4, s) < refB - 5) s -= 4; return s < d ? s : null; });
    // falls into the silence at the very end don't count
    const okFall = (i) => i + 16 <= nb && mean(E, i, i + 16) > -22;
    const maxF = Math.max(0, ...bars.filter(okFall).map((i) => fall[i]));
    // intro ends at the first big rise in the first 40% of the song; outro starts at the last big fall in the
    // last 40% (fallback: where the full beat first/last runs for 16 beats)
    let introEnd = drops.length && drops[0] <= nb * 0.4 ? drops[0] : null;
    if (introEnd == null) for (const i of bars) { if (i > nb * 0.4) break; if (score[i] >= 0.3 * maxS && score[i] >= 6) { introEnd = i; break; } }
    if (introEnd == null) { introEnd = 0; for (const i of bars) if (mean(B, i, i + 16) > refB - 3) { introEnd = i; break; } }
    // outro: right after the last 8 beats at full energy, if that is in the last 40% of the song
    let outroStart = null;
    for (let k = bars.length - 1; k >= 0; k--) { const i = bars[k]; if (i + 4 > nb) continue; if (mean(E, i, i + 4) > -2) { if (i + 4 >= nb * 0.6 && i + 4 < nb - 8) outroStart = i + 4; break; } }
    if (outroStart == null) for (let k = bars.length - 1; k >= 0; k--) { const i = bars[k]; if (i < nb * 0.6) break; if (okFall(i) && fall[i] >= 0.3 * maxF && fall[i] >= 6 && mean(E, i, i + 8) < mean(E, i - 16, i) - 2) { outroStart = i; break; } }
    if (outroStart == null) { outroStart = nb; for (let k = bars.length - 1; k >= 0; k--) { const i = bars[k]; if (i + 16 <= nb && mean(B, i, i + 16) > refB - 3) { outroStart = i + 16; break; } } }
    // breakdowns: 8+ beats of low bass between the intro and the outro
    const breaks = [];
    for (let i = introEnd; i < outroStart; i += 4) {
      if (!(mean(B, i, i + 4) < refB - 6)) continue;
      let j = i; while (j < outroStart && mean(B, j, j + 4) < refB - 6) j += 4;
      if (j - i >= 8) breaks.push({ start: i, end: j });
      i = j;
    }
    const tb = (i) => Math.round((first + i * P) * 1000) / 1000;
    // energy per bar, 0..1, for the overview display
    const energy = []; for (const i of bars) { const v = mean(E, i, i + 4); energy.push(Math.round(Math.max(0, Math.min(1, (v + 24) / 26)) * 100) / 100); }
    return {
      first: tb(0), period: P, beats: nb,
      introEnd: tb(introEnd), outroStart: tb(Math.min(outroStart, nb)),
      drops: drops.map((d, k) => ({ t: tb(d), beat: d, score: Math.round(dropScore[k] * 10) / 10, buildStart: builds[k] != null ? tb(builds[k]) : null })),
      breakdowns: breaks.map((b) => ({ start: tb(b.start), end: tb(b.end) })),
      barEnergy: energy, barStart: tb(downIdx),
    };
  }

  const api = { makeFFT, Analyzer, analyzeStructure, estimateTempo, estimateKey, makeKey, compat, bestShift, transpose, relativeOf, foldBpm, NOTE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.RalpDSP = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
