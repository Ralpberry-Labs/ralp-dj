/*
 * Ralp DJ deck processor (runs on the audio thread, never throttled in background tabs).
 *  - taps a mono copy of the input for beat/key analysis (posted in 2048-sample blocks with frame stamps)
 *  - pitch-shifts the signal by whole semitones for key matching (two crossfaded delay-line grains)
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
      for (let c = 0; c < ch; c++) this.buf[c][this.wp] = input[c] ? input[c][i] : 0;
      if (this.mix !== this.target) this.mix = this.target > this.mix ? Math.min(1, this.mix + this.fade) : Math.max(0, this.mix - this.fade);
      if (this.mix === 0) {
        for (let c = 0; c < ch; c++) output[c][i] = input[c] ? input[c][i] : 0;
      } else {
        const p1 = this.phase, p2 = (p1 + 0.5) % 1;
        const g1 = 0.5 - 0.5 * Math.cos(2 * Math.PI * p1), g2 = 1 - g1;
        const r1 = this.wp - p1 * W - 1, r2 = this.wp - p2 * W - 1;
        const i1 = Math.floor(r1), f1 = r1 - i1, i2 = Math.floor(r2), f2 = r2 - i2;
        for (let c = 0; c < ch; c++) {
          const b = this.buf[c];
          const s1 = b[i1 & mask] * (1 - f1) + b[(i1 + 1) & mask] * f1;
          const s2 = b[i2 & mask] * (1 - f2) + b[(i2 + 1) & mask] * f2;
          const dry = input[c] ? input[c][i] : 0;
          output[c][i] = dry * (1 - this.mix) + (s1 * g1 + s2 * g2) * this.mix;
        }
        this.phase += inc; this.phase -= Math.floor(this.phase);
      }
      this.wp = (this.wp + 1) & mask;
    }
  }
}

class RalpDeckProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(2048); this.fill = 0; this.blockFrame = 0;
    this.shifter = new PitchShifter(2, sampleRate);
    this.port.onmessage = (e) => {
      const d = e.data || {};
      if (d.type === 'shift') this.shifter.setSemis(d.semis);
      if (d.type === 'glide') this.shifter.glide(d.semis, (d.ms / 1000) * sampleRate);
    };
  }
  process(inputs, outputs) {
    const input = inputs[0], output = outputs[0];
    const n = output[0].length;
    if (!input || input.length === 0) { for (const o of output) o.fill(0); return true; } // element paused: nothing to analyse
    // analysis tap (pre-shift, mono)
    for (let i = 0; i < n; i++) {
      if (this.fill === 0) this.blockFrame = currentFrame + i;
      let v = 0; for (let c = 0; c < input.length; c++) v += input[c][i];
      this.block[this.fill++] = v / input.length;
      if (this.fill === this.block.length) {
        this.port.postMessage({ frame: this.blockFrame, samples: this.block, lat: this.shifter.latencyFrames() }, [this.block.buffer]);
        this.block = new Float32Array(2048); this.fill = 0;
      }
    }
    this.shifter.process(input.length === 1 ? [input[0], input[0]] : input, output, n);
    return true;
  }
}
registerProcessor('ralp-deck', RalpDeckProcessor);
