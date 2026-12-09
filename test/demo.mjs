// Records the console (docs/demo-raw.webm) while Ralp DJ mixes two tabs in muted Chrome.
//   node test/demo.mjs                      two local test tracks (reliable, no ads)
//   SRC=yt YT=idA,idB node test/demo.mjs    two YouTube videos (headless YouTube may stop playback)
//   BEATS=32 sets the transition length
import puppeteer from 'puppeteer-core';
import http from 'node:http'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { synth, wav } from './synth.mjs';
const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.env.OUT || path.join(EXT, 'docs', 'demo-raw.webm');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now(); const log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(1).padStart(6), ...a);

let urlA, urlB, server;
if (process.env.SRC === 'yt') {
  const [A, B] = (process.env.YT || 'TW9d8vYrVFQ,3nQNiWdeH2Q').split(',');
  urlA = `https://www.youtube.com/watch?v=${A}`; urlB = `https://www.youtube.com/watch?v=${B}`;
} else {
  const SONGS = { a: { title: 'Night Drive', bpm: 124, tonic: 9, mode: 'min', intro: 0.25, seed: 3 }, b: { title: 'Sunrise', bpm: 127, tonic: 0, mode: 'maj', intro: 0.6, seed: 7 } };
  const cache = path.join(os.tmpdir(), 'ralp-dj-demo'); fs.mkdirSync(cache, { recursive: true });
  const file = (k) => { const s = SONGS[k]; return path.join(cache, `${k}-${s.bpm}-${s.tonic}-${s.mode}.wav`); };
  for (const k of ['a', 'b']) if (!fs.existsSync(file(k))) fs.writeFileSync(file(k), wav(synth({ ...SONGS[k], seconds: 150 })));
  server = http.createServer((req, res) => {
    const m = /^\/(a|b)\.(html|wav)/.exec(req.url);
    if (!m) { res.writeHead(404); return res.end(); }
    if (m[2] === 'html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(`<title>${SONGS[m[1]].title} (test track)</title><audio id="m" src="/${m[1]}.wav" controls></audio>`); }
    const buf = fs.readFileSync(file(m[1]));
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (range) { const s = +range[1], e = range[2] ? +range[2] : buf.length - 1; res.writeHead(206, { 'content-type': 'audio/wav', 'content-range': `bytes ${s}-${e}/${buf.length}`, 'accept-ranges': 'bytes', 'content-length': e - s + 1 }); return res.end(buf.subarray(s, e + 1)); }
    res.writeHead(200, { 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-length': buf.length }); res.end(buf);
  }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  urlA = `${base}/a.html`; urlB = `${base}/b.html`;
}

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, pipe: true, enableExtensions: true,
  userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ralpdj-demo-')), defaultViewport: { width: 1280, height: 760 }, args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required', '--window-size=1280,760'] });
await browser.installExtension(EXT);
const sw = await (await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().includes('background.js'))).worker();
await sw.evaluate(async () => { await ready; settings.together = false; }); // these tests check mix-out handovers
const extId = new URL(sw.url()).host;
if (process.env.BEATS) await sw.evaluate(async (b) => { await ready; settings.beats = b; }, +process.env.BEATS);
const panel = await browser.newPage();
await panel.setViewport({ width: 1280, height: 760, deviceScaleFactor: 1 });
await panel.goto(`chrome-extension://${extId}/src/panel.html`);
const rec = await panel.screencast({ path: OUT, fps: 25 });
log('recording');
const media = 'document.querySelector("video, audio")';
const play = (p) => p.evaluate(`(() => { const v = ${media}; v && v.paused && v.play(); })()`);
// a tab Chrome never showed can't start playing in the background: show it until it really plays, then show the console again
const startShown = async (url) => {
  const p = await browser.newPage(); await p.goto(url, { waitUntil: 'domcontentloaded' });
  for (let i = 0; i < 400; i++) { await play(p); const ok = await p.evaluate(`(() => { const v = ${media}; return !!v && !v.paused && v.currentTime > 0.5 && !document.querySelector('.ad-showing'); })()`); if (ok) break; await sleep(250); }
  await panel.bringToFront(); return p;
};
const snap = () => sw.evaluate(() => snapshot());
await startShown(urlA);
log('A playing');
for (let i = 0; i < 240; i++) {
  await sleep(1000);
  const d = (await snap()).decks.find((x) => x.url === urlA);
  if (d && d.grid && d.grid.conf > 0.3 && d.heardKey && d.time > +(process.env.A_SECONDS || 18)) { log('A read', d.grid.heardBpm.toFixed(1), 'BPM', d.heardKey.camelot); break; }
}
await startShown(urlB);
log('B started');
for (let i = 0; i < 200; i++) {
  await sleep(1000);
  const s = await snap();
  const dA = s.decks.find((x) => x.url === urlA), dB = s.decks.find((x) => x.url === urlB), m = s.mix;
  log(m ? `${m.phase} ${m.plan ? `${m.plan.style} rate ${m.plan.rate.toFixed(3)} semis ${m.plan.semis} [${m.plan.compat.label}] ${(m.plan.notes || []).join('; ')}` : ''}` : 'no mix',
    dA ? `A ${dA.playing ? 'play' : 'paused'}` : '', dB ? `B${dB.ad ? ' ad' : ''}${dB.scanning ? ' scan' : ''} lock=${dB.phaseErrMs != null ? dB.phaseErrMs.toFixed(0) + 'ms' : '-'}` : '');
  if (!m && dB && s.masterId === dB.id && dA && !dA.playing) { log('DONE: B live, A paused'); await sleep(6000); break; }
}
await rec.stop(); await browser.close(); server && server.close();
log('saved', OUT);
