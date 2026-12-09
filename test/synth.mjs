// Makes test tracks with a known tempo and key (kick/snare/hats + bass + chords). Usage:
//   node test/synth.mjs out.wav <bpm> <tonic 0-11> <maj|min> [seconds] [introSilenceSec]
import fs from 'node:fs';

// sections (optional): [{ beats, kick, bass, chords, build }] -> song with an intro, build-ups and drops
export function synth({ bpm, tonic, mode, seconds = 60, sr = 44100, intro = 0, seed = 1, sections = null }) {
  if (sections) seconds = intro + sections.reduce((a, x) => a + x.beats, 0) * 60 / bpm + 1;
  const n = Math.round(seconds * sr), L = new Float32Array(n), R = new Float32Array(n);
  let s = seed; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  const beat = 60 / bpm;
  const midiHz = (m) => 440 * Math.pow(2, (m - 69) / 12);
  // progression as scale degrees (semitones from tonic, chord quality)
  const prog = mode === 'min'
    ? [[0, 'min'], [5, 'min'], [8, 'maj'], [7, 'min']]   // i iv VI v
    : [[0, 'maj'], [7, 'maj'], [9, 'min'], [5, 'maj']];   // I V vi IV
  const add = (buf, i, v) => { if (i >= 0 && i < n) buf[i] += v; };
  const i0 = Math.round(intro * sr);
  const beats = Math.floor((seconds - intro) / beat);
  const secAt = (b) => { if (!sections) return { kick: 1, bass: 1, chords: 1, build: 0 }; let k = b; for (const x of sections) { if (k < x.beats) return { ...x, pos: k }; k -= x.beats; } return { kick: 0, bass: 0, chords: 0, build: 0 }; };
  for (let b = 0; b < beats; b++) {
    const t0 = i0 + Math.round(b * beat * sr), S = secAt(b);
    if (S.build) { // snare roll that speeds up + rising noise: a build-up
      const frac = S.pos / S.beats, hits = frac < 0.5 ? 1 : frac < 0.75 ? 2 : 4;
      for (let h = 0; h < hits; h++) { const st = t0 + Math.round(h * beat / hits * sr); for (let i = 0; i < sr * 0.1; i++) { const t = i / sr; const v = rnd() * Math.exp(-t * 30) * 0.25 * (0.4 + frac); add(L, st + i, v); add(R, st + i, v); } }
      for (let i = 0; i < beat * sr; i++) { const v = rnd() * 0.04 * (frac + i / (beat * sr) / S.beats); add(L, t0 + i, v); add(R, t0 + i, v); }
    }
    if (!S.kick) continue;
    // kick
    for (let i = 0; i < sr * 0.25; i++) { const t = i / sr; const f = 50 + 90 * Math.exp(-t * 30); const v = Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 9) * 0.9; add(L, t0 + i, v); add(R, t0 + i, v); }
    // snare on 2 and 4
    if (b % 2 === 1) for (let i = 0; i < sr * 0.18; i++) { const t = i / sr; const v = (rnd() * 0.5 + Math.sin(2 * Math.PI * 190 * t) * 0.3) * Math.exp(-t * 20) * 0.5; add(L, t0 + i, v); add(R, t0 + i, v); }
    // hats on 8ths
    for (const off of [0, 0.5]) { const h = t0 + Math.round(off * beat * sr); let prev = 0; for (let i = 0; i < sr * 0.05; i++) { const w = rnd(); const v = (w - prev) * Math.exp(-i / sr * 80) * 0.12; prev = w; add(L, h + i, v); add(R, h + i, v * 0.8); } }
  }
  // harmony: one chord per bar
  const bars = Math.floor(beats / 4);
  for (let bar = 0; bar < bars; bar++) {
    const [deg, q] = prog[bar % 4], S = secAt(bar * 4);
    const root = 48 + ((tonic + deg) % 12);
    const notes = [root, root + (q === 'maj' ? 4 : 3), root + 7, root + 12];
    const start = i0 + Math.round(bar * 4 * beat * sr), len = Math.round(4 * beat * sr);
    if (S.chords) for (const m of notes) { const f = midiHz(m); for (let i = 0; i < len; i++) { const t = i / sr; const env = Math.min(1, t * 8) * Math.min(1, (len - i) / sr * 8); const v = (Math.sin(2 * Math.PI * f * t) + 0.3 * Math.sin(4 * Math.PI * f * t)) * 0.05 * env; add(L, start + i, v); add(R, start + i, v); } }
    // bass on each beat
    const bf = midiHz(36 + ((tonic + deg) % 12));
    if (S.bass) for (let k = 0; k < 4; k++) { const bs = start + Math.round(k * beat * sr); for (let i = 0; i < beat * sr * 0.9; i++) { const t = i / sr; const v = Math.sin(2 * Math.PI * bf * t) * Math.exp(-t * 3) * 0.22; add(L, bs + i, v); add(R, bs + i, v); } }
  }
  let peak = 0; for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
  const g = 0.8 / peak; for (let i = 0; i < n; i++) { L[i] *= g; R[i] *= g; }
  return { L, R, sr };
}

export function wav({ L, R, sr }) {
  const n = L.length, buf = Buffer.alloc(44 + n * 4);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 4, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22); buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) { buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, L[i])) * 32767), 44 + i * 4); buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, R[i])) * 32767), 46 + i * 4); }
  return buf;
}

if (process.argv[1] && process.argv[1].endsWith('synth.mjs') && process.argv.length > 4) {
  const [out, bpm, tonic, mode, seconds, intro] = process.argv.slice(2);
  fs.writeFileSync(out, wav(synth({ bpm: +bpm, tonic: +tonic, mode, seconds: +(seconds || 60), intro: +(intro || 0) })));
  console.log('wrote', out);
}
