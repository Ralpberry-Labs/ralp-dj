// Checks the DJ-style stops and song changes in real Chrome (muted):
//   1. pausing the live song fades it out (and tape-stops it) instead of a dead stop
//   2. a song change inside one tab echoes/washes out the ending and fades the next song in
//   3. reverb-wash and tape-stop transitions between two tabs
//   node test/fx.mjs
import puppeteer from 'puppeteer-core';
import http from 'node:http'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { synth, wav } from './synth.mjs';
const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now(); const log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(1).padStart(6), ...a);
let fails = 0; const check = (ok, msg) => { console.log(ok ? 'PASS' : 'FAIL', msg); if (!ok) fails++; };

const SONGS = { a: { bpm: 124, tonic: 9, mode: 'min', intro: 0.25, seed: 3, seconds: 60 }, b: { bpm: 126, tonic: 0, mode: 'maj', intro: 0.6, seed: 7, seconds: 60 } };
const cache = path.join(os.tmpdir(), 'ralp-dj-fx'); fs.mkdirSync(cache, { recursive: true });
const file = (k) => path.join(cache, `${k}.wav`);
for (const k of ['a', 'b']) if (!fs.existsSync(file(k))) fs.writeFileSync(file(k), wav(synth(SONGS[k])));
const server = http.createServer((req, res) => {
  const m = /^\/(a|b|c)\.(html|wav)/.exec(req.url);
  if (!m) { res.writeHead(404); return res.end(); }
  if (m[2] === 'html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(`<title>Song ${m[1]}</title><audio id="m" src="/${m[1] === 'c' ? 'a' : m[1]}.wav" controls></audio>`); }
  const buf = fs.readFileSync(file(m[1] === 'c' ? 'a' : m[1]));
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  if (range) { const s = +range[1], e = range[2] ? +range[2] : buf.length - 1; res.writeHead(206, { 'content-type': 'audio/wav', 'content-range': `bytes ${s}-${e}/${buf.length}`, 'accept-ranges': 'bytes', 'content-length': e - s + 1 }); return res.end(buf.subarray(s, e + 1)); }
  res.writeHead(200, { 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-length': buf.length }); res.end(buf);
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, pipe: true, enableExtensions: true,
  userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ralpdj-fx-')), args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
await browser.installExtension(EXT);
const sw = await (await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().includes('background.js'))).worker();
await sw.evaluate(async () => { await ready; settings.together = false; }); // these tests check mix-out handovers
await sw.evaluate(async () => { await ready; });
const setS = (patch) => sw.evaluate(async (p) => { settings = { ...settings, ...p }; publishWorld(); }, patch);
const deckOf = async (url) => (await sw.evaluate(() => snapshot())).decks.find((d) => d.url === url);
// level of a deck straight from its meter, sampled fast for `ms`
const levels = async (page, ms, every = 60) => {
  const out = []; const end = Date.now() + ms;
  while (Date.now() < end) { const st = await deckOf(page.url()); out.push({ t: Date.now(), lvl: st ? st.level : 0, paused: await page.evaluate(() => document.querySelector('#m').paused) }); await sleep(every); }
  return out;
};
const open = async (url) => { const p = await browser.newPage(); await p.goto(url); await p.evaluate(() => document.querySelector('#m').play()); return p; };

// ---------------------------------------------------------------- 1. soft stop
for (const mode of ['fade', 'tape']) {
  await setS({ softStop: mode });
  const p = await open(`${base}/a.html`);
  await sleep(4000);
  const before = (await levels(p, 600)).map((x) => x.lvl);
  const pre = Math.max(...before);
  const r = await p.evaluate(() => { const el = document.querySelector('#m'); el.pause(); return { pausedRightAway: el.paused, mark: el.dataset.ralpSoft }; });
  const L = await levels(p, 1400, 40);
  const pausedAt = L.find((x) => x.paused); const tPause = pausedAt ? pausedAt.t - L[0].t : null;
  const mid = L.filter((x) => !x.paused && x.t - L[0].t > (mode === 'tape' ? 450 : 300)).map((x) => x.lvl);
  log(mode, 'mark', r.mark, 'pre', pre.toFixed(2), 'levels', L.slice(0, 24).map((x) => (x.paused ? 'P' : x.lvl.toFixed(2))).join(' '));
  check(!r.pausedRightAway, `${mode}: page pause() doesn't stop dead`);
  check(tPause != null && tPause > 350 && tPause < 1300, `${mode}: really pauses after the fade (${tPause} ms)`);
  check(mid.length > 0 && Math.max(...mid) < pre * 0.75, `${mode}: level falls during the stop (${mid.length ? Math.max(...mid).toFixed(2) : '-'} vs ${pre.toFixed(2)})`);
  // resume comes back in
  await p.evaluate(() => document.querySelector('#m').play());
  const R = await levels(p, 1200, 60);
  check(R.some((x) => x.lvl > pre * 0.6), `${mode}: resume comes back to full level`);
  // pause + immediate play while fading = carry on
  await p.evaluate(() => { const el = document.querySelector('#m'); el.pause(); setTimeout(() => el.play(), 150); });
  await sleep(600);
  const C = await levels(p, 1200, 60);
  check(!C.some((x) => x.paused) && Math.max(...C.map((x) => x.lvl)) > pre * 0.6, `${mode}: play during the fade-out carries on (peak ${Math.max(...C.map((x) => x.lvl)).toFixed(2)}${C.some((x) => x.paused) ? ', paused!' : ''})`);
  await p.evaluate(() => { const el = document.querySelector('#m'); el.dataset.ralpSoft = ''; });
  await p.close(); await sleep(800);
}
await setS({ softStop: 'fade' });

// ---------------------------------------------------------------- 2. song change inside one tab
{
  const p = await open(`${base}/c.html`);
  await sleep(9000); // let it find the beat
  await p.evaluate(() => { const el = document.querySelector('#m'); el.currentTime = el.duration - 9; });
  await sleep(2500);
  const pre = Math.max(...(await levels(p, 600)).map((x) => x.lvl));
  // like a playlist: when it ends, the same element loads the next song and plays it
  await p.evaluate((u) => { const el = document.querySelector('#m'); el.addEventListener('ended', () => { el.src = u; el.play(); }, { once: true }); }, `${base}/b.wav`);
  const L = await levels(p, 9000, 80);
  const endIdx = L.findIndex((x, i) => i > 0 && x.lvl > 0.02 && L[i - 1].lvl < 0.02);
  const tail = L.filter((x, i) => i < (endIdx > 0 ? endIdx : L.length)).slice(-14).map((x) => x.lvl);
  log('end-of-song levels', L.map((x) => x.lvl.toFixed(2)).join(' '));
  const st = await deckOf(p.url());
  check(tail.length && Math.min(...tail) < pre * 0.4, `ending fades out (min ${tail.length ? Math.min(...tail).toFixed(2) : '-'} vs ${pre.toFixed(2)})`);
  const after = L.slice(endIdx > 0 ? endIdx : L.length);
  const firstFew = after.slice(0, 4).map((x) => x.lvl), later = after.slice(-5).map((x) => x.lvl);
  check(after.length > 8 && Math.max(...firstFew) < Math.max(...later) * 0.85, `next song fades in (${firstFew.map((x) => x.toFixed(2)).join(',')} → ${later.map((x) => x.toFixed(2)).join(',')})`);
  check(st && st.playing && /b\.wav/.test(await p.evaluate(() => document.querySelector('#m').currentSrc)), 'next song plays');
  await p.close(); await sleep(800);
}

// ---------------------------------------------------------------- 3. wash and tape-stop transitions
for (const style of ['wash', 'brake']) {
  await setS({ style, beats: 16 });
  const pA = await open(`${base}/a.html`);
  await sleep(10000);
  const pB = await open(`${base}/b.html`);
  let done = false, seen = null;
  for (let i = 0; i < 60 && !done; i++) {
    await sleep(500);
    const s = await sw.evaluate(() => snapshot());
    if (s.mix && s.mix.plan) seen = s.mix.plan.style;
    const a = s.decks.find((d) => d.url === pA.url()), b = s.decks.find((d) => d.url === pB.url());
    if (!s.mix && b && s.masterId === b.id && a && !a.playing) done = true;
  }
  check(seen === style, `${style}: planned as ${seen}`);
  check(done, `${style}: mix finished, new tab live, old tab paused`);
  const pausedSrc = await pA.evaluate(() => document.querySelector('#m').paused);
  check(pausedSrc, `${style}: old tab paused`);
  await pA.close(); await pB.close(); await sleep(800);
}
await setS({ style: 'auto', beats: 32 });

// ---------------------------------------------------------------- 4. muted autoplay clips are ignored
{
  const pA = await open(`${base}/a.html`);
  await sleep(6000);
  const pM = await browser.newPage();
  await pM.goto(`${base}/b.html`);
  await pM.evaluate(() => { const el = document.querySelector('#m'); el.muted = true; el.play(); });
  await sleep(4000);
  const s = await sw.evaluate(() => snapshot());
  const a = s.decks.find((d) => d.url === pA.url());
  check(!s.mix && a && a.playing && s.masterId === a.id, 'a muted autoplay clip in another tab does not start a mix');
  await pM.close();

// ---------------------------------------------------------------- 5. cancelling before the drop keeps the new tab silent
  const pB = await open(`${base}/b.html`);
  let sched = false;
  for (let i = 0; i < 40 && !sched; i++) { await sleep(300); const m = (await sw.evaluate(() => snapshot())).mix; sched = !!(m && m.phase === 'scheduled'); }
  check(sched, 'mix got scheduled');
  await sw.evaluate(() => abortMix('test'));
  await sleep(5000);
  const s2 = await sw.evaluate(() => snapshot());
  const a2 = s2.decks.find((d) => d.url === pA.url()), b2 = s2.decks.find((d) => d.url === pB.url());
  check(!s2.mix && a2 && a2.playing && b2 && !b2.playing, `cancel before the drop: old track keeps playing, new tab stays paused (B ${b2 && b2.playing ? 'playing!' : 'paused'})`);
  const lv = Math.max(...(await levels(pA, 1500)).map((x) => x.lvl));
  check(lv > 0.1, `old track is back at full level (${lv.toFixed(2)})`);
  await pA.close(); await pB.close();
}

await browser.close(); server.close();
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
