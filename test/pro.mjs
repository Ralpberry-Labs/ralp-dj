// Pro features in real Chrome (muted): read-ahead finds drops, drop-swap lands the drop on time, mashup in/out,
// power switch, ignored tabs, YouTube Shorts left alone, effects pads.   node test/pro.mjs
import puppeteer from 'puppeteer-core';
import http from 'node:http'; import https from 'node:https'; import { execFileSync } from 'node:child_process'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { synth, wav } from './synth.mjs';
const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now(); const log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(1).padStart(6), ...a);
let fails = 0; const check = (ok, msg) => { console.log(ok ? 'PASS' : 'FAIL', msg); if (!ok) fails++; };

const secs = [{ beats: 32, kick: 1 }, { beats: 16, build: 1 }, { beats: 64, kick: 1, bass: 1, chords: 1 }, { beats: 32, chords: 1 }, { beats: 16, build: 1, chords: 1 }, { beats: 64, kick: 1, bass: 1, chords: 1 }, { beats: 32, kick: 1 }];
const B_BPM = 126, B_INTRO = 0.3, B_P = 60 / B_BPM, DROP1 = B_INTRO + 48 * B_P;
const files = {
  a: wav(synth({ bpm: 124, tonic: 9, mode: 'min', seconds: 150, seed: 3 })),
  b: wav(synth({ bpm: B_BPM, tonic: 0, mode: 'maj', sections: secs, intro: B_INTRO, seed: 7 })),
  c: wav(synth({ bpm: 125, tonic: 7, mode: 'maj', seconds: 150, seed: 5 })),
};
const server = http.createServer((req, res) => {
  const m = /^\/(?:shorts\/)?(a|b|c)\.(html|wav)/.exec(req.url); if (!m) { res.writeHead(404); return res.end(); }
  if (m[2] === 'html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(`<title>Song ${m[1]}</title><audio id="m" src="/${m[1]}.wav" controls></audio>`); }
  const buf = files[m[1]], range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  if (range) { const s = +range[1], e = range[2] ? +range[2] : buf.length - 1; res.writeHead(206, { 'content-type': 'audio/wav', 'content-range': `bytes ${s}-${e}/${buf.length}`, 'accept-ranges': 'bytes', 'content-length': e - s + 1 }); return res.end(buf.subarray(s, e + 1)); }
  res.writeHead(200, { 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-length': buf.length }); res.end(buf);
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
// youtube.com only loads over https: a throwaway self-signed server for the Shorts check
const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ralpdj-cert-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=www.youtube.com', '-keyout', path.join(certDir, 'k.pem'), '-out', path.join(certDir, 'c.pem')], { stdio: 'ignore' });
const tls = https.createServer({ key: fs.readFileSync(path.join(certDir, 'k.pem')), cert: fs.readFileSync(path.join(certDir, 'c.pem')) }, (q, r) => server.emit('request', q, r)).listen(0);
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, pipe: true, enableExtensions: true,
  userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ralpdj-pro-')), acceptInsecureCerts: true, args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required', '--host-resolver-rules=MAP www.youtube.com 127.0.0.1', '--ignore-certificate-errors'] });
await browser.installExtension(EXT);
const sw = await (await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().includes('background.js'))).worker();
await sw.evaluate(async () => { await ready; });
const setS = (patch) => sw.evaluate(async (p) => { await setSettings(p); }, patch);
const snap = () => sw.evaluate(() => snapshot());
const deckOf = async (page) => (await snap()).decks.find((d) => d.url === page.url());
const open = async (url, play = true) => { const p = await browser.newPage(); await p.goto(url); if (play) await p.evaluate(() => document.querySelector('#m').play()); return p; };
const paused = (p) => p.evaluate(() => document.querySelector('#m').paused);
await setS({ autoNext: false, prep: true, together: false });

// ---------------------------------------------------------------- 1. read-ahead
const pA = await open(`${base}/a.html`);
const pB = await open(`${base}/b.html`, false);
await sleep(8000);
let known = null;
for (let i = 0; i < 90 && !known; i++) { await sleep(1000); known = await sw.evaluate(() => { const d = [...decks.values()].find((x) => x.st && x.st.title === 'Song b'); const k = d && knownFor(d); return k && k.structure ? k : null; }); }
check(!!known, `read-ahead prepared the queued song${known ? '' : ' (timed out)'}`);
if (known) {
  const d1 = known.structure.drops[0];
  log('drops', JSON.stringify(known.structure.drops.map((d) => d.t)), 'key', known.key && known.key.camelot, 'bpm', known.bpm.toFixed(2));
  check(d1 && Math.abs(d1.t - DROP1) < 0.06, `first drop found at ${d1 && d1.t.toFixed(3)} s (true ${DROP1.toFixed(3)} s)`);
  check(known.key && known.key.camelot === '8B', `key read where the song is full: ${known.key && known.key.camelot} (want 8B, C major)`);
  check(Math.abs(known.bpm - B_BPM) < 0.25, `tempo ${known.bpm.toFixed(2)} (want ${B_BPM})`);
}
check(await paused(pB), 'queued tab is paused again after the read-ahead');
const bt = await pB.evaluate(() => document.querySelector('#m').currentTime);
check(bt < 1.2, `queued tab waits at its start (${bt.toFixed(2)} s)`);

// ---------------------------------------------------------------- 2. drop swap: the new song's drop lands as the transition ends
await setS({ style: 'auto', beats: 32 });
await sw.evaluate(() => mixNow());
let plan = null;
for (let i = 0; i < 40 && !plan; i++) { await sleep(300); plan = await sw.evaluate(() => mix && mix.plan && mix.phase !== 'scan' ? { ...mix.plan, endEpoch: mix.endEpoch, startEpoch: mix.startEpoch, now: now() } : null); }
check(plan && plan.style === 'drop', `auto picked a drop swap (${plan && plan.style}; ${plan && plan.notes.join('; ')})`);
if (plan) {
  // read B's position right at the planned end, convert to "media time heard"
  const wait = plan.endEpoch - plan.now - 400; if (wait > 0) await sleep(wait);
  let at = null;
  for (let i = 0; i < 30; i++) { const r = await pB.evaluate(() => ({ t: document.querySelector('#m').currentTime, e: performance.timeOrigin + performance.now() })); const r2 = await sw.evaluate(() => now()); if (r.e >= plan.endEpoch - 5) { at = { t: r.t, e: r.e }; break; } await sleep(20); }
  const rate = plan.rate || 1;
  const heardAtEnd = at ? at.t - ((at.e - plan.endEpoch) / 1000) * rate : null;
  log('drop media', plan.dropMedia && plan.dropMedia.toFixed(3), 'B at end', heardAtEnd && heardAtEnd.toFixed(3));
  check(heardAtEnd != null && Math.abs(heardAtEnd - plan.dropMedia) < 0.12, `drop lands on the transition's end (off by ${heardAtEnd != null ? ((heardAtEnd - plan.dropMedia) * 1000).toFixed(0) : '?'} ms of song time)`);
  await sleep(2500);
  const s = await snap(), b = s.decks.find((d) => d.url === pB.url());
  check(!s.mix && s.masterId === b.id && b.playing && await paused(pA), 'after the drop swap: new song live, old one paused');
}

// ---------------------------------------------------------------- 3. mashup: both songs together, beat-locked, then into the new one
const pC = await open(`${base}/c.html`, false);
await sleep(3000);
await sw.evaluate(() => { const d = [...decks.values()].find((x) => x.st && x.st.title === 'Song c'); startMix(masterId, d.id, 'mashup'); });
let ph = null;
const tM = Date.now(); for (let i = 0; i < 120 && ph !== 'mashup'; i++) { await sleep(300); ph = await sw.evaluate(() => mix && mix.phase); } console.log("  mashup started after", ((Date.now() - tM) / 1000).toFixed(1), "s");
check(ph === 'mashup', `mashup running (${ph})`);
await sleep(6000);
{
  const s = await snap(), b = s.decks.find((d) => d.url === pB.url()), c = s.decks.find((d) => d.url === pC.url());
  check(b.playing && c.playing && s.mix && s.mix.phase === 'mashup', 'both songs play together');
  check(b.vocal === 'inst' && c.vocal === 'vox', `vocals: playing beat without vocals (${b.vocal}), new song vocals only (${c.vocal})`);
  check(c.phaseErrMs != null && Math.abs(c.phaseErrMs) < 30, `beats locked (${c.phaseErrMs != null ? Math.round(c.phaseErrMs) : '?'} ms)`);
  check(c.level > 0.05 && b.level > 0.05, `both audible (levels ${b.level.toFixed(2)}, ${c.level.toFixed(2)})`);
}
await sw.evaluate(() => endMashup('in'));
for (let i = 0; i < 60; i++) { await sleep(500); if (!(await sw.evaluate(() => !!mix))) break; }
{
  const s = await snap(), b = s.decks.find((d) => d.url === pB.url()), c = s.decks.find((d) => d.url === pC.url());
  check(!s.mix && s.masterId === c.id && c.playing && await paused(pB), 'mashup ends into the new song, the other pauses');
  check(c.vocal === 'off' && b.vocal === 'off', `vocals back to full (${c.vocal}, ${b.vocal})`);
}

// ---------------------------------------------------------------- 4. effects pads on the live deck
{
  const cid = (await deckOf(pC)).id;
  const cmd = (m) => sw.evaluate((id, m) => tell(id, m), cid, m);
  const peak = async (ms) => { let m = 0; const end = Date.now() + ms; while (Date.now() < end) { m = Math.max(m, (await deckOf(pC)).level); await sleep(50); } return m; };
  for (const name of ['echo', 'reverb', 'flanger', 'phaser', 'gate']) { await cmd({ type: 'fx', name, on: true }); await sleep(400); const d = await deckOf(pC), pk = await peak(1000); check(d.fx[name] && pk > 0.05, `${name} on, sound still flows (peak ${pk.toFixed(2)})`); await cmd({ type: 'fx', name, on: false }); }
  await cmd({ type: 'roll', beats: 0.5 }); await sleep(900); let d = await deckOf(pC); check(d.rolling === 0.5 && d.level > 0.03, `loop roll 1/2 beat plays (${d.level.toFixed(2)})`);
  await cmd({ type: 'roll', beats: 0 }); await sleep(300); d = await deckOf(pC); check(d.rolling === 0, 'roll released');
  const t1 = await pC.evaluate(() => document.querySelector('#m').currentTime);
  await cmd({ type: 'scratch', on: true }); await sleep(1200); d = await deckOf(pC); check(d.scratching && d.level > 0.02, `scratch plays (${d.level.toFixed(2)})`);
  await cmd({ type: 'scratch', on: false }); const t2 = await pC.evaluate(() => document.querySelector('#m').currentTime);
  check(t2 - t1 > 1.0, `song kept running underneath the scratch (slip mode, +${(t2 - t1).toFixed(2)} s)`);
  await cmd({ type: 'build', beats: 8 }); await sleep(600); d = await deckOf(pC); check(!!d.building, 'build-up running');
  for (let i = 0; i < 40 && (await deckOf(pC)).building; i++) await sleep(250); await sleep(400); d = await deckOf(pC); check(!d.building && d.level > 0.05, `drop landed, song back (${d.level.toFixed(2)})`);
  await cmd({ type: 'drums', pattern: 'four' }); await sleep(800); d = await deckOf(pC); check(d.drums === 'four', 'drum machine on');
  await cmd({ type: 'drums', pattern: 'off' });
  await cmd({ type: 'vocal', mode: 'inst' }); await sleep(500); { const pk = await peak(800); d = await deckOf(pC); check(d.vocal === 'inst' && pk > 0.03, `vocal cut keeps the beat (peak ${pk.toFixed(2)})`); }
  await cmd({ type: 'vocal', mode: 'off' });
  // drop pads: each runs, lands on a bar line, and the song comes back at full level afterwards
  for (const kind of ['echoout', 'backspin', 'bassdrop', 'stutter', 'swell', 'helix', 'reverse']) {
    await sleep(600);
    await cmd({ type: 'pad', kind });
    let seen = false, lo = 9; const end = Date.now() + 9000;
    while (Date.now() < end) { const x = await deckOf(pC); if (x.padding === kind) { seen = true; lo = Math.min(lo, x.level); } else if (seen) break; await sleep(60); }
    await sleep(700); const pk = await peak(900), x = await deckOf(pC);
    check(seen && !x.padding && pk > 0.08 && x.playing, `${kind}: ran and the song came back (dip ${lo.toFixed(2)}, after ${pk.toFixed(2)})`);
    if (kind === 'stutter') check(lo < 0.05, `${kind}: the track really drops out in between (${lo.toFixed(3)})`);
    if (kind === 'echoout') check(lo < pk * 0.4, `${kind}: only the echo tail is left in the break (${lo.toFixed(3)} vs ${pk.toFixed(2)})`);
  }
  // pressing one pad, then cancelling, leaves nothing behind
  await cmd({ type: 'pad', kind: 'stutter' }); await sleep(900); await cmd({ type: 'cancelPad' }); await sleep(600);
  { const pk = await peak(1200), x = await deckOf(pC); check(!x.padding && pk > 0.08, `cancelled pad: clean, full level (${pk.toFixed(2)})`); }
}

// ---------------------------------------------------------------- 5. ignored tab: starting it doesn't mix
{
  const did = (await deckOf(pA)).id;
  await sw.evaluate((id) => { const d = decks.get(id); ignoredTabs.add(d.tabId); d.ignored = true; post(d, { type: 'ignore', on: true }); }, did);
  await pA.evaluate(() => { const el = document.querySelector('#m'); el.currentTime = 10; el.play(); });
  await sleep(4000);
  const s = await snap();
  check(!s.mix && s.masterId === (await deckOf(pC)).id, 'an ignored tab playing does not start a mix');
  const a = await deckOf(pA); check(a.ignored, 'tab shows as ignored');
  await pA.evaluate(() => { const el = document.querySelector('#m'); el.pause(); });
  await sleep(300); check(await paused(pA), 'ignored tab pauses straight away (no fade hooks)');
}

// ---------------------------------------------------------------- 6. power off: tabs play normally
{
  await setS({ enabled: false });
  const pD = await open(`${base}/a.html`);
  await sleep(4000);
  const s = await snap();
  check(!s.mix, 'switched off: a new song does not start a mix');
  await pC.evaluate(() => document.querySelector('#m').pause()); await sleep(250);
  check(await paused(pC), 'switched off: pause stops right away');
  await setS({ enabled: true });
  await pD.close();
}

// ---------------------------------------------------------------- 7. YouTube Shorts are left alone (www.youtube.com mapped to this server)
{
  const pS = await browser.newPage();
  await pS.goto(`https://www.youtube.com:${tls.address().port}/shorts/a.html`);
  await pS.evaluate(() => document.querySelector('#m').play());
  await sleep(4000);
  const s = await snap();
  check(!s.mix && s.masterId === (await deckOf(pC)).id, 'a YouTube Short playing does not start a mix');
  await pS.evaluate(() => document.querySelector('#m').pause()); await sleep(200);
  check(await pS.evaluate(() => document.querySelector('#m').paused), 'Short pauses normally');
  await pS.close();
}

// ---------------------------------------------------------------- 8. a tab that was read ahead, then played by hand, is heard
{
  await setS({ enabled: true, autoMix: false });
  const pR = await open(`${base}/a.html?r`, false); await sleep(2500);
  const r = await deckOf(pR);
  await sw.evaluate((id) => new Promise((res) => { const d = decks.get(id); d.preppedFor = null; prepBusy = false; d.prepping = request(id, { type: 'prep' }, 200000).then(res); }), r.id);
  await pR.evaluate(() => document.querySelector('#m').play());
  let pk = 0; for (let i = 0; i < 30; i++) { await sleep(100); pk = Math.max(pk, (await deckOf(pR)).level); }
  check(pk > 0.05, `a read-ahead tab played by hand is heard (level ${pk.toFixed(2)})`);
  await pR.evaluate(() => document.querySelector('#m').pause()); await pR.close();
}

// ---------------------------------------------------------------- 9. TOGETHER: start a second song by hand, both keep playing, beat-locked
{
  await setS({ enabled: true, autoMix: true, together: true });
  const all = await browser.pages();
  for (const p of all) await p.evaluate(() => { const m = document.querySelector('#m'); if (m) m.pause(); }).catch(() => {});
  await sleep(1500);
  const p1 = await open(`${base}/a.html?t1`); await sleep(5000);
  const p2 = await open(`${base}/c.html?t2`);
  let ph = null; const t0 = Date.now();
  for (let i = 0; i < 120 && ph !== 'mashup'; i++) { await sleep(300); ph = await sw.evaluate(() => mix && mix.phase); }
  console.log('  together started after', ((Date.now() - t0) / 1000).toFixed(1), 's');
  check(ph === 'mashup', `second song locks in alongside the first (${ph})`);
  await sleep(6000);
  const s = await snap(), d1 = s.decks.find((d) => d.url === p1.url()), d2 = s.decks.find((d) => d.url === p2.url());
  check(d1.playing && d2.playing, 'both songs still playing 6 s later');
  check(d1.level > 0.03 && d2.level > 0.03, `both audible (${d1.level.toFixed(2)}, ${d2.level.toFixed(2)})`);
  check(d2.vocal === 'off' && d1.vocal === 'off', 'no vocals cut: both songs full');
  check(d2.phaseErrMs != null && Math.abs(d2.phaseErrMs) < 30, `beats locked (${d2.phaseErrMs != null ? d2.phaseErrMs.toFixed(0) : '?'} ms)`);
  // LOCK: compulsory while together; tempo edits refused until unlocked, relocks on the beat
  const panelSend = (msg) => sw.evaluate(async (m) => { if (!self.__fp) { self.__fp = { l: null, onDisconnect: { addListener() {} }, onMessage: { addListener(f) { self.__fp.l = f; } }, postMessage() {} }; onPanel(self.__fp); } await self.__fp.l(m); }, msg);
  check((await snap()).mix.locked === true, 'together starts locked');
  const r0 = d2.baseRate;
  await panelSend({ type: 'deck', id: d2.id, cmd: { type: 'rate', rate: 1.06 } }); await sleep(800);
  check(Math.abs((await deckOf(p2)).baseRate - r0) < 0.005, 'locked: tempo change refused');
  await panelSend({ type: 'lock', on: false }); await sleep(300);
  await panelSend({ type: 'deck', id: d2.id, cmd: { type: 'rate', rate: 1.06 } }); await sleep(800);
  const u = await deckOf(p2);
  check(!(await snap()).mix.locked && Math.abs(u.baseRate - 1.06) < 0.005, `unlocked: tempo can be changed (${u.rate.toFixed(3)})`);
  await panelSend({ type: 'lock', on: true }); await sleep(9000);
  const l = await deckOf(p2);
  check((await snap()).mix.locked && Math.abs(l.baseRate - r0) < 0.005 && l.phaseErrMs != null && Math.abs(l.phaseErrMs) < 30, `locked again: back on tempo and beat (base rate ${l.baseRate.toFixed(3)} vs ${r0.toFixed(3)}, ${l.phaseErrMs != null ? l.phaseErrMs.toFixed(0) : '?'} ms)`);
  // you stop one yourself: the other carries on
  await p1.evaluate(() => document.querySelector('#m').pause()); await sleep(2500);
  const s2 = await snap(), e2 = s2.decks.find((d) => d.url === p2.url());
  check(e2.playing && e2.level > 0.03 && !s2.mix && s2.masterId === e2.id, `pausing one leaves the other playing on its own (playing ${e2.playing}, level ${e2.level.toFixed(2)}, mix ${s2.mix && s2.mix.phase}, master ${s2.masterId === e2.id}, role ${e2.role})`);
  await p2.evaluate(() => document.querySelector('#m').pause()); await p1.close(); await p2.close();
}

await browser.close(); server.close(); tls.close();
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
