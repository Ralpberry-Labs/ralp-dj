// Real-site smoke test (muted): does the deck engine hook YouTube's player, load the worklet (CSP) and read BPM/key?
import puppeteer from 'puppeteer-core';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ids = (process.env.YT || 'dQw4w9WgXcQ').split(',');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, pipe: true, enableExtensions: true,
  userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ralpdj-yt-')), args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required', '--window-size=1280,800'] });
await browser.installExtension(EXT);
const sw = await (await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().includes('background.js'))).worker();
for (const id of ids) {
  const p = await browser.newPage();
  p.on('console', (m) => { if (/ralp/i.test(m.text())) console.log('[page]', m.text()); });
  await p.goto(`https://www.youtube.com/watch?v=${id}`, { waitUntil: 'domcontentloaded' });
  await sleep(4000);
  const info = await p.evaluate(() => { const v = document.querySelector('video'); if (v && v.paused) v.play().catch(() => {}); return { title: document.title, hasVideo: !!v, src: v && v.currentSrc.slice(0, 30) }; });
  console.log(id, info);
  for (let i = 0; i < 8; i++) {
    await sleep(4000);
    const s = await sw.evaluate(() => snapshot());
    const d = s.decks.find((x) => x.url && x.url.includes(id));
    console.log(`  t+${(i + 1) * 4}s`, d ? { mode: d.mode, worklet: d.canShift, ad: d.ad, playing: d.playing, time: d.time && d.time.toFixed(1), analysed: d.analysedSec && d.analysedSec.toFixed(1), bpm: d.grid && d.grid.heardBpm.toFixed(2), conf: d.grid && d.grid.conf.toFixed(2), key: d.heardKey && `${d.heardKey.name} ${d.heardKey.camelot}` } : 'no deck');
  }
}
await browser.close();
