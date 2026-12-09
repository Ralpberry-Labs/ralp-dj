// Two real YouTube tabs (muted): play A, then start B like a user would, watch Ralp DJ mix.
import puppeteer from 'puppeteer-core';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const [A, B] = (process.env.YT || 'dQw4w9WgXcQ,OPf0YbXqDm0').split(',');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(14, 21), ...a);
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, pipe: true, enableExtensions: true,
  userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ralpdj-ytm-')), args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
await browser.installExtension(EXT);
const sw = await (await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().includes('background.js'))).worker();
const open = async (id) => { const p = await browser.newPage(); await p.goto(`https://www.youtube.com/watch?v=${id}`, { waitUntil: 'domcontentloaded' }); return p; };
const pA = await open(A);
await sleep(3000); await pA.evaluate(() => { const v = document.querySelector('video'); v && v.paused && v.play(); });
log('A playing'); await sleep(26000);
const pB = await open(B); await pB.bringToFront();
log('B opened (YouTube autoplays it)');
await sleep(1500); await pB.evaluate(() => { const v = document.querySelector('video'); v && v.paused && v.play(); });
const brief = (d) => d && `${d.playing ? '▶' : '❚❚'} ${d.title.slice(0, 26)} t=${d.time.toFixed(1)} rate=${d.rate.toFixed(4)} bpm=${d.grid ? d.grid.heardBpm.toFixed(1) : '-'} key=${d.heardKey ? d.heardKey.camelot : '-'}${d.semis ? ' shift ' + d.semis : ''}${d.phaseErrMs != null ? ' lock ' + d.phaseErrMs.toFixed(0) + 'ms' : ''}${d.ad ? ' AD' : ''}${d.scanning ? ' SCAN' : ''}`;
for (let i = 0; i < 160; i++) {
  await sleep(1500);
  const s = await sw.evaluate(() => snapshot());
  const dA = s.decks.find((x) => x.url.includes(A)), dB = s.decks.find((x) => x.url.includes(B));
  const m = s.mix;
  log(m ? `${m.phase}${m.plan ? ` ${m.plan.style} rate ${m.plan.rate.toFixed(4)} semis ${m.plan.semis} [${m.plan.compat.label}] ${(m.plan.notes || []).join('; ')}` : ''}` : 'no mix', '|A', brief(dA), '|B', brief(dB));
  if (!m && dB && s.masterId === dB.id && dA && !dA.playing) { log('DONE: B live, A paused'); break; }
}
await browser.close();
