// Screenshot of the console with two songs loaded (muted headless Chrome): node test/shot.mjs [out.png] [width]
import puppeteer from 'puppeteer-core';
import http from 'node:http'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { synth, wav } from './synth.mjs';
const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.argv[2] || path.join(EXT, 'test/out/console.png'), WIDTH = +(process.argv[3] || 1400);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secs = [{ beats: 32, kick: 1 }, { beats: 16, build: 1 }, { beats: 64, kick: 1, bass: 1, chords: 1 }, { beats: 32, chords: 1 }, { beats: 16, build: 1, chords: 1 }, { beats: 64, kick: 1, bass: 1, chords: 1 }, { beats: 32, kick: 1 }];
const files = { a: wav(synth({ bpm: 124, tonic: 9, mode: 'min', seconds: 120, seed: 3 })), b: wav(synth({ bpm: 126, tonic: 0, mode: 'maj', sections: secs, intro: 0.3, seed: 7 })) };
const server = http.createServer((req, res) => {
  const m = /^\/(a|b)\.(html|wav)/.exec(req.url); if (!m) { res.writeHead(404); return res.end(); }
  if (m[2] === 'html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(`<title>${m[1] === 'a' ? 'Night Drive' : 'Sunrise (Club Mix)'}</title><audio id="m" src="/${m[1]}.wav" controls></audio>`); }
  const buf = files[m[1]], range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  if (range) { const s = +range[1], e = range[2] ? +range[2] : buf.length - 1; res.writeHead(206, { 'content-type': 'audio/wav', 'content-range': `bytes ${s}-${e}/${buf.length}`, 'accept-ranges': 'bytes', 'content-length': e - s + 1 }); return res.end(buf.subarray(s, e + 1)); }
  res.writeHead(200, { 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-length': buf.length }); res.end(buf);
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await puppeteer.launch({ executablePath: process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, pipe: true, enableExtensions: true,
  userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ralpdj-shot-')), args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
await browser.installExtension(EXT);
const sw = await (await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().includes('background.js'))).worker();
const extId = new URL(sw.url()).host;
const pa = await browser.newPage(); await pa.goto(`${base}/a.html`); await pa.evaluate(() => document.querySelector('#m').play());
const pb = await browser.newPage(); await pb.goto(`${base}/b.html`);
const panel = await browser.newPage(); const perr = []; panel.on('pageerror', (e) => perr.push(String(e))); panel.on('console', (m) => { if (m.type() === 'error') perr.push(m.text()); }); await panel.setViewport({ width: WIDTH, height: 1000 }); await panel.goto(`chrome-extension://${extId}/src/panel.html`);
await pa.bringToFront(); await sleep(9000);
// read the queued song ahead (whole song at 8x) so the overview shows its drops
await panel.bringToFront();
const bid = await sw.evaluate(() => snapshot().decks.find((d) => d.title.startsWith('Sunrise'))?.id);
if (bid) await sw.evaluate((id) => { prepBusy = false; const d = decks.get(id); prepBusy = true; d.prepping = request(id, { type: 'prep' }, 120000).then((r) => { if (r.ok) remember(d, r); }).finally(() => { prepBusy = false; d.prepping = null; pushPanels(true); }); }, bid);
for (let i = 0; i < 60; i++) { await sleep(1000); const k = await sw.evaluate((id) => !!(knownFor(decks.get(id)) || {}).structure, bid); if (k) break; }
await sleep(1500);
const err = await panel.evaluate(() => document.querySelector('#needle').style.transform + ' ' + JSON.stringify([...document.querySelectorAll('.deck')].map((x) => x.className)));
await panel.screenshot({ path: OUT, fullPage: true });
console.log('saved', OUT, perr.length ? 'PANEL ERRORS: ' + perr.join(' | ') : 'no panel errors', err || '', JSON.stringify(await sw.evaluate((id) => (knownFor(decks.get(id)) || {}).structure?.drops, bid)));
await browser.close(); server.close();
