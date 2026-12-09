// node test/dsp.test.mjs  — checks tempo, beat phase, key and Camelot rules on synthetic tracks.
import { createRequire } from 'node:module';
import { synth } from './synth.mjs';
const require = createRequire(import.meta.url);
const D = require('../src/dsp.js');

let fails = 0;
const ok = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) fails++; };

// Camelot rules (incl. Alps's example: C minor <-> E♭ major are relative = mix as-is)
const Cm = D.makeKey(0, 'min'), Eb = D.makeKey(3, 'maj'), Am = D.makeKey(9, 'min'), C = D.makeKey(0, 'maj'), G = D.makeKey(7, 'maj'), Fs = D.makeKey(6, 'maj');
ok(Cm.camelot === '5A' && Eb.camelot === '5B', `C minor=${Cm.camelot}, E♭ major=${Eb.camelot}`);
ok(Am.camelot === '8A' && C.camelot === '8B' && G.camelot === '9B', `A minor=${Am.camelot}, C=${C.camelot}, G=${G.camelot}`);
ok(D.compat(Cm, Eb).kind === 'relative', `C minor -> E♭ major: ${D.compat(Cm, Eb).label}`);
ok(D.bestShift(Cm, Eb).semis === 0, 'no key shift needed for relative keys');
ok(D.compat(C, G).kind === 'adjacent', 'C -> G adjacent');
ok(D.compat(C, Fs).kind === 'clash', 'C -> F♯ clashes');
const fix = D.bestShift(C, D.makeKey(1, 'maj'));
ok(fix.semis !== 0 && fix.result.kind !== 'clash', `C vs D♭ major: shift ${fix.semis} -> ${fix.result.label}`);

const cases = [
  { bpm: 124, tonic: 9, mode: 'min' }, { bpm: 128, tonic: 0, mode: 'maj' }, { bpm: 98, tonic: 0, mode: 'min' },
  { bpm: 140, tonic: 3, mode: 'maj' }, { bpm: 174, tonic: 2, mode: 'min' }, { bpm: 87.5, tonic: 7, mode: 'maj' },
];
for (const c of cases) {
  const tr = synth({ ...c, seconds: 30, intro: 0.37 });
  const a = new D.Analyzer(tr.sr);
  const mono = new Float32Array(tr.L.length); for (let i = 0; i < mono.length; i++) mono[i] = (tr.L[i] + tr.R[i]) / 2;
  for (let i = 0; i < mono.length; i += 2048) a.push(mono.subarray(i, i + 2048), i / tr.sr);
  const t = a.tempo(20), k = a.key();
  const beat = 60 / c.bpm;
  // phase error vs true grid (beats start at intro)
  let ph = ((t.anchor - 0.37) / beat) % 1; if (ph > 0.5) ph -= 1; if (ph < -0.5) ph += 1;
  const downErr = (((t.downbeat - 0.37) / beat) % 4 + 4) % 4;
  const oct = [0.5, 1, 2].find((m) => Math.abs(t.bpm - c.bpm * m) < 0.15 * m);
  ok(oct === 1 || (oct && c.bpm > 160), `${c.bpm} BPM -> ${t.bpm.toFixed(2)} (conf ${t.confidence.toFixed(2)})`);
  ok(Math.abs(ph * beat) < 0.02, `   beat phase error ${(ph * beat * 1000).toFixed(1)} ms; downbeat on beat ${Math.round(downErr) % 4 + 1}`);
  const want = D.makeKey(c.tonic, c.mode);
  ok(k && k.camelot === want.camelot, `   key ${want.name} (${want.camelot}) -> ${k && k.name} (${k && k.camelot}, conf ${k && k.confidence.toFixed(2)})`);
}
// 2x scan (pitch not preserved): tempo doubles, key stays
{
  const tr = synth({ bpm: 122, tonic: 4, mode: 'min', seconds: 32 });
  const a = new D.Analyzer(tr.sr);
  const m = new Float32Array(Math.floor(tr.L.length / 2)); for (let i = 0; i < m.length; i++) m[i] = (tr.L[2 * i] + tr.R[2 * i]) / 2;
  for (let i = 0; i < m.length; i += 2048) a.push(m.subarray(i, i + 2048), i / tr.sr);
  const t = (a.speed = 2, a.tempo(16, 2)), k = a.key();
  ok(Math.abs(t.bpm - 122) < 0.3, `2x scan: ${t.bpm.toFixed(2)} BPM (want 122)`);
  ok(k.camelot === D.makeKey(4, 'min').camelot, `2x scan key: ${k.name} (want E minor)`);
}
// song structure: intro, build-ups, drops, breakdown, outro on a song with known sections (also with a grid a beat off)
{
  const secs = [{ beats: 32, kick: 1 }, { beats: 16, build: 1 }, { beats: 64, kick: 1, bass: 1, chords: 1 }, { beats: 32, chords: 1 }, { beats: 16, build: 1, chords: 1 }, { beats: 64, kick: 1, bass: 1, chords: 1 }, { beats: 32, kick: 1 }];
  const bpm = 126, P = 60 / bpm, song = synth({ bpm, tonic: 5, mode: 'min', sections: secs, intro: 0.4, seed: 9 });
  const N = 2048, fft = D.makeFFT(N), mag = new Float64Array(N / 2), fr = new Float64Array(N), sr = song.sr, samples = [];
  for (let s = 0; s + N < song.L.length; s += 1024) { for (let i = 0; i < N; i++) fr[i] = (song.L[s + i] + song.R[s + i]) * 0.5 * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / N)); fft(fr, mag); let b = 0, m = 0; for (let k = 1; k < N / 2; k++) { const f = k * sr / N, p = mag[k] ** 2; if (f >= 30 && f < 150) b += p; else if (f >= 150 && f < 2500) m += p; } samples.push({ t: (s + N / 2) / sr, bass: b, mid: m }); }
  const beat = (t) => Math.round((t - 0.4) / P);
  for (const off of [0, 1, -1]) {
    const st = D.analyzeStructure(samples, { downbeat: 0.4 + 12 * P + off * P, period: P }, song.L.length / sr);
    const drops = st.drops.map((d) => beat(d.t)).join(',');
    ok(drops === '48,160', `structure (grid ${off ? (off > 0 ? 'a beat late' : 'a beat early') : 'right'}): drops at beats ${drops} (want 48,160)`);
    if (!off) {
      ok(st.drops.map((d) => beat(d.buildStart)).join(',') === '32,144', `structure: build-ups at ${st.drops.map((d) => beat(d.buildStart)).join(',')} (want 32,144)`);
      ok(beat(st.introEnd) === 48 && beat(st.outroStart) === 224, `structure: intro ends ${beat(st.introEnd)}, outro starts ${beat(st.outroStart)} (want 48, 224)`);
      ok(st.breakdowns.length === 1 && beat(st.breakdowns[0].start) === 112, `structure: breakdown from ${st.breakdowns.map((b) => beat(b.start) + '-' + beat(b.end)).join(' ')} (want 112-160)`);
    }
  }
  // a song with no structure (one steady loop) has no drops
  const flat = synth({ bpm: 120, tonic: 0, mode: 'maj', seconds: 70 }), fs2 = [];
  for (let s = 0; s + N < flat.L.length; s += 1024) { for (let i = 0; i < N; i++) fr[i] = flat.L[s + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / N)); fft(fr, mag); let b = 0, m = 0; for (let k = 1; k < N / 2; k++) { const f = k * sr / N, p = mag[k] ** 2; if (f >= 30 && f < 150) b += p; else if (f >= 150 && f < 2500) m += p; } fs2.push({ t: (s + N / 2) / sr, bass: b, mid: m }); }
  const st2 = D.analyzeStructure(fs2, { downbeat: 0, period: 0.5 }, 70);
  ok(st2 && st2.drops.length === 0, `structure: steady loop has no drops (${st2 && st2.drops.length})`);
}
console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
