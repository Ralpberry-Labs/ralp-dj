/*
 * Ralp DJ deck processor (runs on the audio thread, never throttled in background tabs).
 *  - taps a mono copy of the input for beat/key analysis (posted in 2048-sample blocks with frame stamps)
 *  - keeps the last few seconds of audio so the deck can loop-roll, stutter and scratch like a DJ player in
 *    slip mode: the song keeps running underneath and comes back in time when the effect is released
 *  - pitch-shifts the signal by semitones for key matching and tape stops (two crossfaded delay-line grains)
 */
class PitchShifter {
  constructor(channels, sampleRate) {
    this.W = Math.round(sampleRate * 0.05); // 50 ms grain
    this.size = 1 << Math.ceil(Math.log2(this.W * 2 + 8));
    this.buf = Array.from({ length: channels }, () => new Float32Array(this.size));
    this.wp = 0; this.phase = 0; this.ratio = 1; this.mix = 0; this.target = 0; this.fade = 1 / (sampleRate * 0.06);
    this.glideN = 0; this.glideStep = 1; this.glideTo = 1; this.glideEndSemis = 0;
  }
  setSemis(s) { this.glideN = 0; this.ratio = Math.pow(2, s / 12); this.target = s === 0 ? 0 : 1; }
  // smooth pitch glide (tape stop / spin-down): ratio moves exponentially to the target over `frames`
  glide(s, frames) {
    this.glideTo = Math.pow(2, s / 12); this.glideEndSemis = s;
    this.glideN = Math.max(1, Math.round(frames)); this.glideStep = Math.pow(this.glideTo / this.ratio, 1 / this.glideN);
    this.target = 1;
  }
  latencyFrames() { return this.mix > 0.5 ? this.W / 2 : 0; }
  process(input, output, n) {
    const ch = output.length, size = this.size, mask = size - 1, W = this.W;
    let inc = (1 - this.ratio) / W;
    for (let i = 0; i < n; i++) {
      if (this.glideN > 0) { this.ratio *= this.glideStep; inc = (1 - this.ratio) / W; if (--this.glideN === 0) { this.ratio = this.glideTo; if (this.glideEndSemis === 0) this.target = 0; } }
      for (let c = 0; c < ch; c++) this.buf[c][this.wp] = input[c][i];
      if (this.mix !== this.target) this.mix = this.target > this.mix ? Math.min(1, this.mix + this.fade) : Math.max(0, this.mix - this.fade);
      if (this.mix === 0) {
        for (let c = 0; c < ch; c++) output[c][i] = input[c][i];
      } else {
        const p1 = this.phase, p2 = (p1 + 0.5) % 1;
        const g1 = 0.5 - 0.5 * Math.cos(2 * Math.PI * p1), g2 = 1 - g1;
        const r1 = this.wp - p1 * W - 1, r2 = this.wp - p2 * W - 1;
        const i1 = Math.floor(r1), f1 = r1 - i1, i2 = Math.floor(r2), f2 = r2 - i2;
        for (let c = 0; c < ch; c++) {
          const b = this.buf[c];
          const s1 = b[i1 & mask] * (1 - f1) + b[(i1 + 1) & mask] * f1;
          const s2 = b[i2 & mask] * (1 - f2) + b[(i2 + 1) & mask] * f2;
          output[c][i] = input[c][i] * (1 - this.mix) + (s1 * g1 + s2 * g2) * this.mix;
        }
        this.phase += inc; this.phase -= Math.floor(this.phase);
      }
      this.wp = (this.wp + 1) & mask;
    }
  }
}

// Recent-audio memory + slip effects (loop roll / stutter / scratch).
class Slip {
  constructor(sampleRate) {
    this.sr = sampleRate;
    this.size = 1 << Math.ceil(Math.log2(sampleRate * 6)); this.mask = this.size - 1;
    this.rb = [new Float32Array(this.size), new Float32Array(this.size)]; this.wp = 0;
    this.on = false; this.kind = 'roll'; this.wet = 0; this.wetStep = 1 / (sampleRate * 0.006); // 6 ms crossfade in/out
    this.snap = [new Float32Array(1), new Float32Array(1)]; this.snapLen = 0;
    this.loopPos = 0;                                   // roll
    this.pos = 0; this.target = 0; this.vel = 0;        // scratch: the read head chases a target position
    this.pattern = null; this.patT = 0;
  }
  takeSnap(frames) {
    frames = Math.max(64, Math.min(this.size - 1, Math.round(frames)));
    if (this.snap[0].length < frames) this.snap = [new Float32Array(frames), new Float32Array(frames)];
    const start = this.wp - frames;
    for (let c = 0; c < 2; c++) { const s = this.snap[c], r = this.rb[c]; for (let i = 0; i < frames; i++) s[i] = r[(start + i) & this.mask]; }
    this.snapLen = frames;
  }
  roll(frames) { this.takeSnap(frames); this.loopPos = 0; this.kind = 'roll'; this.on = true; }
  scratchStart(seconds) { this.takeSnap(seconds * this.sr); this.pos = this.target = this.snapLen - 2; this.vel = 1; this.pattern = null; this.kind = 'scratch'; this.on = true; }
  // patterns run entirely on the audio thread so they stay tight: baby scratch = pull back, push forward
  scratchPattern(beatFrames, depthBeats) {
    this.takeSnap(Math.max(beatFrames * 2, this.sr));
    this.pos = this.target = this.snapLen - 2; this.vel = 1; this.patT = 0;
    this.pattern = { period: Math.max(64, beatFrames / 2), depth: beatFrames * (depthBeats || 0.22) };
    this.kind = 'scratch'; this.on = true;
  }
  // tape moves on a snapshot: backspin (fast backwards, slowing to a stop), reverse (backwards at speed 1),
  // helix (a looped beat whose speed, and so pitch, climbs)
  tape(frames, { vel, decayFrames, toVel, rampFrames, loop }) {
    this.takeSnap(frames);
    this.pos = vel < 0 ? this.snapLen - 2 : 0; this.vel = vel; this.loop = !!loop;
    this.mult = decayFrames ? Math.pow(0.5, 1 / decayFrames) : 1;
    this.add = rampFrames ? (toVel - vel) / rampFrames : 0; this.toVel = toVel != null ? toVel : vel;
    this.kind = 'tape'; this.on = true;
  }
  release() { this.on = false; this.pattern = null; }
  // records `n` frames of io (2 channels) and replaces them with the effect output while active
  process(io, n) {
    const mask = this.mask, rb = this.rb, sL = this.snap[0], sR = this.snap[1];
    for (let i = 0; i < n; i++) {
      const l = io[0][i], r = io[1][i];
      rb[0][this.wp] = l; rb[1][this.wp] = r; this.wp = (this.wp + 1) & mask;
      if (this.on && this.wet < 1) this.wet = Math.min(1, this.wet + this.wetStep);
      else if (!this.on && this.wet > 0) this.wet = Math.max(0, this.wet - this.wetStep);
      if (this.wet === 0 || !this.snapLen) continue;
      let el, er;
      if (this.kind === 'roll') {
        const L = this.snapLen, p = this.loopPos, fadeN = Math.min(96, L >> 2);
        const g = p < fadeN ? p / fadeN : (p > L - fadeN ? (L - p) / fadeN : 1); // de-click the loop seam
        el = sL[p] * g; er = sR[p] * g;
        this.loopPos = p + 1 >= L ? 0 : p + 1;
      } else if (this.kind === 'tape') {
        const L = this.snapLen;
        if (this.loop) { if (this.pos >= L - 2) this.pos -= L - 2; else if (this.pos < 0) this.pos += L - 2; }
        const inside = this.pos >= 0 && this.pos <= L - 2;
        if (inside) {
          const i0 = Math.floor(this.pos), f = this.pos - i0;
          const edge = this.loop ? Math.min(1, Math.min(this.pos, L - 2 - this.pos) / 96) : 1; // de-click the loop seam
          const slow = Math.min(1, Math.abs(this.vel) * 4); // a stopping platter fades out
          el = (sL[i0] * (1 - f) + sL[i0 + 1] * f) * edge * slow; er = (sR[i0] * (1 - f) + sR[i0 + 1] * f) * edge * slow;
        } else { el = 0; er = 0; }
        this.pos += this.vel;
        this.vel *= this.mult;
        if (this.add) { this.vel += this.add; if ((this.add > 0 && this.vel > this.toVel) || (this.add < 0 && this.vel < this.toVel)) { this.vel = this.toVel; this.add = 0; } }
      } else {
        if (this.on && this.pattern) {
          const P = this.pattern, x = (this.patT % P.period) / P.period; // 0..1 over half a beat
          const shape = x < 0.4 ? 0.5 - 0.5 * Math.cos(Math.PI * x / 0.4) : 0.5 + 0.5 * Math.cos(Math.PI * (x - 0.4) / 0.6);
          this.target = this.snapLen - 2 - P.depth * shape; this.patT++;
        }
        // the platter has weight: velocity eases toward where the hand is
        const want = this.on ? (this.target - this.pos) * 0.012 : 1;
        this.vel += (want - this.vel) * 0.2;
        this.pos += this.vel;
        if (this.pos < 1) { this.pos = 1; this.vel = 0; } else if (this.pos > this.snapLen - 2) { this.pos = this.snapLen - 2; this.vel = 0; }
        const i0 = Math.floor(this.pos), f = this.pos - i0;
        el = sL[i0] * (1 - f) + sL[i0 + 1] * f; er = sR[i0] * (1 - f) + sR[i0 + 1] * f;
      }
      const w = this.wet;
      io[0][i] = l * (1 - w) + el * w; io[1][i] = r * (1 - w) + er * w;
    }
  }
}

// Centre-channel vocal control (no neural net, so it runs in real time anywhere): lead vocals sit in the
// middle of the stereo image between ~150 Hz and ~7.5 kHz. mode 'inst' removes that centre (karaoke),
// mode 'vox' keeps only that centre. Bass stays in for 'inst' so the track keeps its weight.
class Lp2 { // 2nd-order Butterworth low-pass
  constructor(f, sr) { const w = 2 * Math.PI * f / sr, c = Math.cos(w), al = Math.sin(w) / Math.SQRT2, a0 = 1 + al; this.b0 = (1 - c) / 2 / a0; this.b1 = (1 - c) / a0; this.b2 = this.b0; this.a1 = -2 * c / a0; this.a2 = (1 - al) / a0; this.x1 = this.x2 = this.y1 = this.y2 = 0; }
  run(x) { const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2; this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y; return y; }
}
class Vocal {
  constructor(sr) { this.lo = [new Lp2(150, sr), new Lp2(150, sr)]; this.hi = [new Lp2(7500, sr), new Lp2(7500, sr)]; this.mode = 'off'; this.amt = 0; this.step = 1 / (sr * 0.08); this.kind = 'inst'; }
  set(mode) { if (mode !== 'off') this.kind = mode; this.mode = mode; }
  process(io, n) {
    const want = this.mode === 'off' ? 0 : 1;
    if (want === 0 && this.amt === 0) return;
    const L = io[0], R = io[1], inst = this.kind === 'inst';
    for (let i = 0; i < n; i++) {
      if (this.amt !== want) this.amt = want > this.amt ? Math.min(1, this.amt + this.step) : Math.max(0, this.amt - this.step);
      const a = this.amt, l = L[i], r = R[i];
      const lowL = this.lo[0].run(l), lowR = this.lo[1].run(r);
      const restL = l - lowL, restR = r - lowR;
      const midL = this.hi[0].run(restL), midR = this.hi[1].run(restR);
      const hiL = restL - midL, hiR = restR - midR, c = (midL + midR) * 0.5;
      if (inst) { L[i] = lowL + (midL - a * c) + hiL; R[i] = lowR + (midR - a * c) + hiR; }
      else { const k = 1 - a; L[i] = lowL * k + c + k * (midL - c) + hiL * (1 - 0.6 * a); R[i] = lowR * k + c + k * (midR - c) + hiR * (1 - 0.6 * a); }
    }
  }
}

class RalpDeckProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(2048); this.fill = 0; this.blockFrame = 0;
    this.shifter = new PitchShifter(2, sampleRate);
    this.slip = new Slip(sampleRate);
    this.vocal = new Vocal(sampleRate);
    this.queue = []; // commands to run at an exact audio frame (rolls and drops land on the beat)
    this.tmp = [new Float32Array(128), new Float32Array(128)];
    this.port.onmessage = (e) => {
      const d = e.data || {};
      if (d.type === 'clearQueue') { this.queue = d.tag ? this.queue.filter((x) => x.tag !== d.tag) : []; return; }
      // an immediate vocal/slip command overrides any scheduled one of the same kind
      if (d.at == null && d.type === 'vocal') this.queue = this.queue.filter((x) => x.type !== 'vocal');
      if (d.at != null && d.at * sampleRate > currentFrame + 64) { this.queue.push(d); this.queue.sort((a, b) => a.at - b.at); return; }
      this.run(d);
    };
  }
  run(d) {
    {
      const s = this.slip;
      if (d.type === 'shift') this.shifter.setSemis(d.semis);
      else if (d.type === 'glide') this.shifter.glide(d.semis, (d.ms / 1000) * sampleRate);
      else if (d.type === 'roll') s.roll(d.seconds * sampleRate);
      else if (d.type === 'scratchStart') s.scratchStart(d.seconds || 3);
      else if (d.type === 'scratchMove') { if (s.on && s.kind === 'scratch') s.target = Math.max(1, Math.min(s.snapLen - 2, s.snapLen - 2 + d.offset * sampleRate)); }
      else if (d.type === 'scratchPattern') s.scratchPattern(d.beatSeconds * sampleRate, d.depth);
      else if (d.type === 'spin') s.tape(Math.min(4, d.seconds || 3) * sampleRate, { vel: -(d.speed || 3), decayFrames: (d.halfLife || 0.18) * sampleRate });
      else if (d.type === 'reverse') s.tape(d.seconds * sampleRate, { vel: -1 });
      else if (d.type === 'helix') s.tape(d.seconds * sampleRate, { vel: 1, toVel: d.toRate || 2, rampFrames: (d.rampSec || 1) * sampleRate, loop: true });
      else if (d.type === 'slipOff') s.release();
      else if (d.type === 'vocal') this.vocal.set(d.mode);
    }
  }
  process(inputs, outputs) {
    const input = inputs[0], output = outputs[0];
    const n = output[0].length;
    while (this.queue.length && this.queue[0].at * sampleRate <= currentFrame + n) this.run(this.queue.shift());
    if (this.tmp[0].length < n) this.tmp = [new Float32Array(n), new Float32Array(n)];
    const io = this.tmp, has = input && input.length > 0;
    if (has) {
      const L = input[0], R = input.length > 1 ? input[1] : input[0];
      for (let i = 0; i < n; i++) {
        // analysis tap (the untouched song, mono)
        if (this.fill === 0) this.blockFrame = currentFrame + i;
        this.block[this.fill++] = (L[i] + R[i]) * 0.5;
        if (this.fill === this.block.length) {
          this.port.postMessage({ frame: this.blockFrame, samples: this.block, lat: this.shifter.latencyFrames() }, [this.block.buffer]);
          this.block = new Float32Array(2048); this.fill = 0;
        }
        io[0][i] = L[i]; io[1][i] = R[i];
      }
    } else {
      // element paused: nothing to analyse, but a scratch/roll in progress still sounds
      if (!this.slip.on && this.slip.wet === 0) { for (const o of output) o.fill(0); return true; }
      io[0].fill(0, 0, n); io[1].fill(0, 0, n);
    }
    this.slip.process(io, n);
    this.vocal.process(io, n);
    if (output.length > 1) this.shifter.process(io, output, n);
    else { this.shifter.process(io, [output[0], io[1]], n); }
    return true;
  }
}
registerProcessor('ralp-deck', RalpDeckProcessor);
