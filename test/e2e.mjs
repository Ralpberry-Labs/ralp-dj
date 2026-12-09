// End-to-end: real Chrome (muted), two tabs with synthetic songs, checks the auto-mix.
//   CHROME=/path/to/chrome node test/e2e.mjs
import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { synth, wav } from './synth.mjs';

const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SONGS = { a: { bpm: 124, tonic: 9, mode: 'min', intro: 0.25 }, b: { bpm: +(process.env.B_BPM || 127), tonic: +(process.env.B_TONIC || 0), mode: process.env.B_MODE || 'maj', intro: 0.6 } };
const cache = path.join(os.tmpdir(), 'ralp-dj-e2e'); fs.mkdirSync(cache, { recursive: true });
for (const [k, s] of Object.entries(SONGS)) { const f = path.join(cache, `${k}-${s.bpm}-${s.tonic}-${s.mode}.wav`); if (!fs.existsSync(f)) fs.writeFileSync(f, wav(synth({ ...s, seconds: 90 }))); }
const server = http.createServer((req, res) => {
  const m = /^\/(a|b)\.(html|wav)/.exec(req.url);
  if (!m) { res.writeHead(404); return res.end(); }
  if (m[2] === 'html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(`<title>Song ${m[1].toUpperCase()}</title><audio id="m" src="/${m[1]}.wav" controls></audio>`); }
  const S = SONGS[m[1]]; const buf = fs.readFileSync(path.join(cache, `${m[1]}-${S.bpm}-${S.tonic}-${S.mode}.wav`));
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  if (range) { const s = +range[1], e = range[2] ? +range[2] : buf.length - 1; res.writeHead(206, { 'content-type': 'audio/wav', 'content-range': `bytes ${s}-${e}/${buf.length}`, 'accept-ranges': 'bytes', 'content-length': e - s + 1 }); return res.end(buf.subarray(s, e + 1)); }
  res.writeHead(200, { 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-length': buf.length }); res.end(buf);
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: true, pipe: true, enableExtensions: true,
  userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ralpdj-prof-')),
  args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'],
});
await browser.installExtension(EXT);
const sw = await (await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().includes('background.js'), { timeout: 10000 })).worker();
await sw.evaluate(async () => { await ready; settings.together = false; }); // these tests check mix-out handovers
const log = (...a) => console.log(new Date().toISOString().slice(14, 23), ...a);
for (let round = 1; round <= (+process.env.ROUNDS || 1); round++) {
console.log(`--- round ${round}`);
const pA = await browser.newPage(); pA.on('console', (m) => log('[A]', m.text()));
await pA.goto(`${base}/a.html`); await pA.evaluate(() => document.querySelector('#m').play());
log('A playing; letting it analyse');
await sleep(12000);
let snap = await sw.evaluate(() => snapshot());
const dA = snap.decks.find((d) => d.id === snap.masterId);
log('A deck:', dA && { bpm: dA.grid && dA.grid.heardBpm.toFixed(2), conf: dA.grid && dA.grid.conf.toFixed(2), key: dA.heardKey && dA.heardKey.name, mode: dA.mode });

const pB = await browser.newPage(); pB.on('console', (m) => log('[B]', m.text()));
await pB.goto(`${base}/b.html`); await pB.evaluate(() => document.querySelector('#m').play());
log('B started (should be muted + scanned, then mixed)');
const PA = 60 / SONGS.a.bpm, PB = 60 / SONGS.b.bpm;
const truth = async () => {
  const [a, b] = await Promise.all([pA, pB].map((p) => p.evaluate(() => { const e = document.querySelector('#m'); return { ct: e.currentTime, rate: e.playbackRate, paused: e.paused, t: performance.timeOrigin + performance.now() }; })));
  const ctB = b.ct + (a.t - b.t) / 1000 * b.rate; // bring B to A's sample instant
  let d = ((a.ct - SONGS.a.intro) / PA) % 1 - ((ctB - SONGS.b.intro) / PB) % 1; d -= Math.round(d);
  return { a, b, phaseErrMs: d * PA * 1000 };
};
const errs = []; let shot = !!process.env.SHOT;
const extId = new URL(sw.url()).host;
for (let i = 0; i < 70; i++) {
  await sleep(500);
  snap = await sw.evaluate(() => snapshot());
  const t = await truth();
  const B = snap.decks.find((d) => d.tabId !== dA.tabId);
  const m = snap.mix;
  if (m && m.phase === 'mixing' && !t.b.paused && !t.a.paused) errs.push(t.phaseErrMs);
  if (shot && m && m.phase === 'mixing' && errs.length > 6) {
    shot = false;
    for (const [w, name] of [[1280, 'wide'], [420, 'side']]) {
      const pp = await browser.newPage(); await pp.setViewport({ width: w, height: w > 800 ? 760 : 1250, deviceScaleFactor: 2 });
      await pp.goto(`chrome-extension://${extId}/src/panel.html`); await sleep(1500);
      await pp.screenshot({ path: `${process.env.SHOT}-${name}.png` }); await pp.close();
    }
    log('screenshots saved');
  }
  if (i % 2 === 0) log(`mix=${m ? m.phase + '/' + (m.plan ? m.plan.style + ' rate ' + m.plan.rate.toFixed(4) + ' semis ' + m.plan.semis + ' ' + m.plan.compat.label : '') : 'none'} master=${snap.masterId === dA.id ? 'A' : 'B'} A:${t.a.paused ? 'paused' : 'play'} B:${t.b.paused ? 'paused' : 'play'} rateB=${t.b.rate.toFixed(4)} truePhaseErr=${t.phaseErrMs.toFixed(1)}ms pllErr=${B && B.phaseErrMs != null ? B.phaseErrMs.toFixed(1) : '-'} scan=${m && m.scan ? JSON.stringify(m.scan) : ''}`);
  if (!m && snap.masterId !== dA.id && t.a.paused) { log('mix finished: B is live, A paused'); break; }
}
const tail = errs.slice(-10);
if (tail.length) log(`true beat alignment during mix: mean |err| ${(tail.reduce((s, x) => s + Math.abs(x), 0) / tail.length).toFixed(1)} ms over last ${tail.length} samples`);
await pA.close(); await pB.close(); await sleep(500);
}
await browser.close(); server.close();
