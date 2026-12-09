/* Ralp DJ console (side panel / full tab). Talks to the conductor over a port. */
(() => {
  'use strict';
  const DSP = window.RalpDSP;
  const $ = (s, r = document) => r.querySelector(s);
  const now = () => performance.timeOrigin + performance.now();
  const fmt = (t) => { if (!isFinite(t) || t < 0) return '—'; t = Math.floor(t); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
  const trim = (t) => (t || '').length > 48 ? t.slice(0, 46) + '…' : (t || '');
  let port = null, S = null, fxTarget = 'live';
  const waves = new Map(); // deckId -> {frames:[[l,m,h]], max, at}
  const decksUI = {};

  function connect() {
    port = chrome.runtime.connect({ name: 'panel' });
    port.onMessage.addListener(onMsg);
    port.onDisconnect.addListener(() => setTimeout(connect, 500));
  }
  const send = (m) => { try { port.postMessage(m); } catch { /* reconnecting */ } };
  const deckCmd = (id, cmd) => id && send({ type: 'deck', id, cmd });
  function deckState(id) { return S && id && S.decks.find((d) => d.id === id); }

  // segmented radio groups
  function seg(sel, onPick) {
    const root = $(sel), btns = [...root.querySelectorAll('button')];
    btns.forEach((b) => (b.onclick = () => { setSeg(root, b.dataset.v); onPick(b.dataset.v); }));
    return root;
  }
  function setSeg(root, v) { for (const b of root.querySelectorAll('button')) { const on = b.dataset.v === String(v); b.setAttribute('aria-checked', String(on)); b.tabIndex = 0; } }
  // a button that acts while held (mouse, touch, Space/Enter)
  function holdable(btn, down, up) {
    let held = false;
    const on = (e) => { if (held) return; held = true; btn.classList.add('down'); down(); if (e && e.pointerId != null) btn.setPointerCapture(e.pointerId); };
    const off = () => { if (!held) return; held = false; btn.classList.remove('down'); up(); };
    btn.addEventListener('pointerdown', (e) => { e.preventDefault(); on(e); });
    btn.addEventListener('pointerup', off); btn.addEventListener('pointercancel', off); btn.addEventListener('lostpointercapture', off);
    btn.addEventListener('keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); on(); } });
    btn.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') off(); });
    btn.addEventListener('blur', off);
    btn.onclick = (e) => e.preventDefault();
  }

  // ------------------------------------------------------------ build decks
  for (const slot of ['A', 'B']) {
    const root = $(`#deck${slot}`);
    root.appendChild($('#deckTpl').content.cloneNode(true));
    $('.slot-pill', root).textContent = slot;
    $('.deck-name', root).textContent = `DECK ${slot}`;
    const ui = decksUI[slot] = {
      root, slot, id: null, angle: 0,
      title: $('.title', root), artist: $('.artist', root), bpm: $('.bpm b', root), key: $('.key b', root), keyName: $('.key small', root),
      tempo: $('.tempo', root), beats: [...root.querySelectorAll('.beats i')], badge: $('.badge', root), vinyl: $('.vinyl', root), label: $('.vinyl .label', root),
      canvas: $('canvas.wave', root), over: $('canvas.overview', root), t: $('.pos .t', root), d: $('.pos .d', root), seek: $('.seek', root), play: $('.play', root), sync: $('.sync', root),
      prep: $('.prep', root), ignore: $('.ignore', root), pct: $('.pct', root),
      semis: $('.semis', root), meter: $('.meter div', root), fader: $('.fader', root), rate: $('.rate', root), knobs: [...root.querySelectorAll('.knob input')], knobUpd: [],
    };
    ui.play.onclick = () => { const st = deckState(ui.id); if (st) deckCmd(ui.id, { type: 'transport', action: st.playing ? 'pause' : 'play' }); };
    ui.sync.onclick = () => { const on = ui.sync.getAttribute('aria-pressed') === 'true'; send({ type: on ? 'unsync' : 'sync', id: ui.id }); ui.sync.setAttribute('aria-pressed', String(!on)); };
    ui.prep.onclick = () => ui.id && send({ type: 'prepNow', id: ui.id });
    ui.ignore.onclick = () => { const st = deckState(ui.id); if (st) send({ type: 'ignoreTab', id: ui.id, on: !st.ignored }); };
    root.querySelectorAll('.nudge').forEach((b) => (b.onclick = () => deckCmd(ui.id, { type: 'nudge', amount: +b.dataset.a })));
    $('.kdown', root).onclick = () => { const st = deckState(ui.id); if (st) deckCmd(ui.id, { type: 'shift', semis: Math.max(-6, (st.semis || 0) - 1) }); };
    $('.kup', root).onclick = () => { const st = deckState(ui.id); if (st) deckCmd(ui.id, { type: 'shift', semis: Math.min(6, (st.semis || 0) + 1) }); };
    $('.goto', root).onclick = () => ui.id && send({ type: 'focus', id: ui.id });
    ui.seek.oninput = () => { ui.seeking = true; };
    ui.seek.onchange = () => { deckCmd(ui.id, { type: 'transport', action: 'seek', time: +ui.seek.value }); ui.seeking = false; };
    ui.over.onclick = (e) => { const st = deckState(ui.id); if (!st || !isFinite(st.duration)) return; const r = ui.over.getBoundingClientRect(); deckCmd(ui.id, { type: 'transport', action: 'seek', time: (e.clientX - r.left) / r.width * st.duration }); };
    ui.fader.oninput = () => deckCmd(ui.id, { type: 'user', key: 'fader', value: +ui.fader.value });
    ui.rate.oninput = () => deckCmd(ui.id, { type: 'rate', rate: +ui.rate.value });
    ui.rate.ondblclick = () => { ui.rate.value = 1; deckCmd(ui.id, { type: 'rate', rate: 1 }); };
    for (const k of ui.knobs) {
      const lab = k.closest('.knob'), name = lab.querySelector('.cap').textContent, dial = lab.querySelector('.dial');
      k.setAttribute('aria-label', `Deck ${slot} ${name}`);
      const upd = () => {
        const v = +k.value, min = +k.min, max = +k.max, x = (v - min) / (max - min);
        dial.style.setProperty('--a', `${-135 + 270 * x}deg`);
        dial.style.setProperty('--p', `${x * 75}%`);
        lab.classList.toggle('killed', k.dataset.k.startsWith('eq') && v < 0.05);
        k.setAttribute('aria-valuetext', k.dataset.k === 'filter' ? (v < -0.02 ? `low-pass ${Math.round(-v * 100)}%` : v > 0.02 ? `high-pass ${Math.round(v * 100)}%` : 'off') : (v < 0.05 ? 'killed' : `${Math.round(20 * Math.log10(v))} dB`));
      };
      k.oninput = () => {
        upd();
        const key = k.dataset.k;
        if (key === 'filter') deckCmd(ui.id, { type: 'user', key: 'filter', value: +k.value });
        else deckCmd(ui.id, { type: 'user', key: 'eq', band: +key.slice(2), value: +k.value });
      };
      // drag up/down like a hardware knob
      let drag = null;
      lab.addEventListener('pointerdown', (e) => { drag = { y: e.clientY, v: +k.value }; lab.setPointerCapture(e.pointerId); e.preventDefault(); k.focus(); });
      lab.addEventListener('pointermove', (e) => { if (!drag) return; const span = +k.max - +k.min; k.value = Math.max(+k.min, Math.min(+k.max, drag.v + (drag.y - e.clientY) / 150 * span)); k.oninput(); });
      lab.addEventListener('pointerup', () => (drag = null));
      lab.ondblclick = () => { k.value = k.dataset.k === 'filter' ? 0 : 1; k.oninput(); };
      upd(); ui.knobUpd.push(upd);
    }
  }

  // ------------------------------------------------------------ mixer + settings
  $('#mixBtn').onclick = () => send({ type: 'mixNow' });
  $('#mashBtn').onclick = () => send({ type: 'mashup' });
  $('#mashKeepB').onclick = () => send({ type: 'endMashup', keep: 'in' });
  $('#mashKeepA').onclick = () => send({ type: 'endMashup', keep: 'out' });
  $('#lockBtn').onclick = () => send({ type: 'lock', on: !(S && S.mix && S.mix.locked) });
  $('#abortBtn').onclick = () => send({ type: 'abort' });
  $('#xfader').oninput = (e) => send({ type: 'xfader', value: +e.target.value });
  $('#xfader').ondblclick = (e) => { e.target.value = 0.5; send({ type: 'xfader', value: 0.5 }); };
  $('#openFull').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('src/panel.html') });
  const patch = (p) => send({ type: 'settings', patch: p });
  $('#autoMix').onclick = () => patch({ autoMix: !(S && S.settings.autoMix) });
  $('#together').onclick = () => patch({ together: !(S && S.settings.together) });
  $('#power').onclick = () => patch({ enabled: !(S && S.settings.enabled !== false) });
  $('#powerOn').onclick = () => patch({ enabled: true });
  const styleSeg = seg('#styleSeg', (v) => patch({ style: v }));
  const beatsSeg = seg('#beatsSeg', (v) => patch({ beats: +v }));
  const fxTargetSeg = seg('#fxTarget', (v) => { fxTarget = v; renderFx(); });
  setSeg(fxTargetSeg, 'live');
  const setting = (id, key, conv = (x) => x) => { const el = $(id); el.onchange = () => patch({ [key]: el.type === 'checkbox' ? el.checked : conv(el.value) }); };
  for (const k of ['autoNext', 'prep', 'smartNext', 'keyMatch', 'levelMatch', 'returnTempo', 'toasts', 'trackFade']) setting(`#${k}`, k);
  setting('#maxTempo', 'maxTempo', Number); setting('#softStop', 'softStop'); setting('#mashupVocals', 'mashupVocals');

  // ------------------------------------------------------------ FX engine
  const fxId = () => {
    if (!S) return null;
    if (fxTarget === 'A' || fxTarget === 'B') return S.slots[fxTarget];
    return S.masterId || S.slots.A || S.slots.B;
  };
  const fx = (cmd) => { const id = fxId(); if (id) deckCmd(id, cmd); else note('Play a song first: effects work on a playing deck.'); };
  for (const b of document.querySelectorAll('[data-fx]')) b.onclick = () => { const st = deckState(fxId()); const on = !(st && st.fx && st.fx[b.dataset.fx]); fx({ type: 'fx', name: b.dataset.fx, on }); b.setAttribute('aria-pressed', String(on)); };
  for (const b of document.querySelectorAll('[data-roll]')) holdable(b, () => fx({ type: 'roll', beats: +b.dataset.roll }), () => fx({ type: 'roll', beats: 0 }));
  holdable($('#scratchPad'), () => fx({ type: 'scratch', on: true }), () => fx({ type: 'scratch', on: false }));
  $('#buildPad').onclick = () => fx({ type: 'build', beats: 8 });
  $('#brakePad').onclick = () => fx({ type: 'brake' });
  $('#impactPad').onclick = () => { fx({ type: 'hit', kind: 'boom' }); fx({ type: 'hit', kind: 'crash' }); };
  document.querySelectorAll('[data-pad]').forEach((b) => (b.onclick = () => fx({ type: 'pad', kind: b.dataset.pad })));
  $('#fxClear').onclick = () => { fx({ type: 'clearFx' }); fx({ type: 'drums', pattern: 'off' }); };
  const vocalSeg = seg('#vocalSeg', (v) => fx({ type: 'vocal', mode: v }));
  const drumSeg = seg('#drumSeg', (v) => fx({ type: 'drums', pattern: v }));
  function renderFx() {
    const st = deckState(fxId());
    for (const b of document.querySelectorAll('[data-fx]')) b.setAttribute('aria-pressed', String(!!(st && st.fx && st.fx[b.dataset.fx])));
    setSeg(vocalSeg, st && st.vocal || 'off'); setSeg(drumSeg, st && st.drums || 'off');
    const slot = S && (S.slots.A === fxId() ? 'A' : S.slots.B === fxId() ? 'B' : '');
    const on = st ? [...Object.keys(st.fx || {}).filter((k) => st.fx[k]), st.vocal && st.vocal !== 'off' ? (st.vocal === 'inst' ? 'no vocals' : 'vocals only') : '', st.drums && st.drums !== 'off' ? `drums ${st.drums}` : '', st.building ? 'building…' : '', st.padding ? `${st.padding}…` : ''].filter(Boolean) : [];
    document.querySelectorAll('[data-pad]').forEach((b) => b.classList.toggle('on', !!(st && st.padding === b.dataset.pad)));
    $('#fxOn').textContent = st ? `on deck ${slot || '?'}: ${trim(st.title)}${on.length ? ' · ' + on.join(', ') : ''}` : 'no deck';
  }
  function note(text) { const n = $('#notice'); n.textContent = text; n.hidden = false; clearTimeout(n._t); n._t = setTimeout(() => (n.hidden = true), 5000); }

  // ------------------------------------------------------------ state
  let lastAnnounce = '';
  function announce(text) { if (text !== lastAnnounce) { lastAnnounce = text; $('#mixState').textContent = text; } }

  function onMsg(m) {
    if (m.type === 'wave') {
      let w = waves.get(m.id); if (!w) waves.set(m.id, (w = { frames: [], max: [1e-6, 1e-6, 1e-6] }));
      for (const f of m.wave) { w.frames.push(f); for (let i = 0; i < 3; i++) w.max[i] = Math.max(w.max[i] * 0.9995, f[i]); }
      if (w.frames.length > 400) w.frames.splice(0, w.frames.length - 400);
      w.at = now();
      return;
    }
    if (m.type === 'notice') { note(m.text); return; }
    if (m.type !== 'state') return;
    S = m;
    const st = m.settings;
    for (const k of ['autoNext', 'prep', 'smartNext', 'keyMatch', 'levelMatch', 'returnTempo', 'toasts', 'trackFade']) $(`#${k}`).checked = st[k] !== false && !!st[k];
    for (const [id, key] of [['#softStop', 'softStop'], ['#maxTempo', 'maxTempo'], ['#mashupVocals', 'mashupVocals']]) if (document.activeElement !== $(id)) $(id).value = String(st[key]);
    if (document.activeElement !== $('#xfader')) $('#xfader').value = m.xfader;
    setSeg(styleSeg, st.style); setSeg(beatsSeg, st.beats);
    const on = st.enabled !== false;
    $('#power').setAttribute('aria-pressed', String(on)); $('#power').setAttribute('aria-label', on ? 'Ralp DJ on' : 'Ralp DJ off');
    $('#offBanner').hidden = on;
    $('#autoMix').setAttribute('aria-pressed', String(!!st.autoMix));
    $('#together').setAttribute('aria-pressed', String(st.together !== false));
    for (const slot of ['A', 'B']) renderDeck(decksUI[slot], deckState(m.slots[slot]));
    renderMixer(); renderNext(); renderFx();
  }

  function renderDeck(ui, d) {
    const changed = ui.id !== (d && d.id);
    ui.id = d ? d.id : null;
    ui.root.classList.toggle('vacant', !d);
    if (!d) { ui.badge.textContent = ''; ui.badge.className = 'badge'; return; }
    const mix = S.mix, isMaster = S.masterId === d.id, isIn = mix && mix.inId === d.id, isOut = mix && mix.outId === d.id;
    ui.root.classList.toggle('live', isMaster && d.playing);
    ui.root.classList.toggle('ignored', !!d.ignored);
    const lockedDeck = !!(S.mix && S.mix.locked && (d.id === S.mix.inId || d.id === S.mix.outId));
    ui.root.classList.toggle('locked', lockedDeck);
    for (const el of [ui.rate, ui.sync, ...ui.root.querySelectorAll('.nudge, .kdown, .kup')]) { el.disabled = lockedDeck; if (lockedDeck) el.title = 'Locked to the other song: press 🔒 LOCKED to unlock'; }
    let b = '', cls = 'badge';
    if (d.ignored) b = 'IGNORED';
    else if (d.ad) { b = 'AD'; cls += ' scan'; }
    else if (d.prepPct != null) { b = `READING ${Math.round(d.prepPct * 100)}%`; cls += ' scan'; }
    else if (d.scanning) { b = 'READING BEAT'; cls += ' scan'; }
    else if (isIn) { b = mix.phase === 'mashup' ? 'MASHUP' : mix.phase === 'mixing' ? 'MIXING IN' : 'CUED'; cls += ' in'; }
    else if (isOut && mix.phase !== 'scan') { b = mix.phase === 'mashup' ? 'MASHUP' : 'MIXING OUT'; cls += ' live'; }
    else if (isMaster && d.playing) { b = 'LIVE'; cls += ' live'; }
    else if (d.playing) b = 'PLAYING';
    else if (S.nextId === d.id) { b = 'NEXT'; cls += ' in'; }
    else b = d.ended ? 'ENDED' : 'PAUSED';
    ui.badge.textContent = b; ui.badge.className = cls;
    ui.ignore.setAttribute('aria-pressed', String(!!d.ignored)); ui.ignore.title = d.ignored ? 'Ignored: click to let Ralp DJ use this tab again' : 'Ignore this tab (Ralp DJ leaves it alone)';
    ui.title.textContent = d.title || d.host; ui.title.title = d.title || '';
    ui.artist.textContent = d.artist || d.host || '';
    if (d.art && ui.artUrl !== d.art) { ui.artUrl = d.art; ui.label.style.backgroundImage = `url("${d.art.replace(/"/g, '')}")`; }
    const g = d.grid, scanBpm = isIn && mix.scan && mix.scan.bpm, knownBpm = d.known && d.known.bpm;
    ui.bpm.textContent = g ? g.heardBpm.toFixed(1) : scanBpm ? (scanBpm * (d.rate || 1)).toFixed(1) : knownBpm ? knownBpm.toFixed(1) : '—';
    ui.bpm.parentElement.title = g ? `confidence ${Math.round(g.conf * 100)}%` : '';
    const k = d.heardKey || (isIn && mix.scan && mix.scan.key) || (d.known && d.known.key);
    if (k) { ui.key.textContent = k.camelot; ui.keyName.textContent = k.short; } else { ui.key.textContent = '—'; ui.keyName.textContent = ''; }
    const pct = ((d.rate || 1) - 1) * 100;
    ui.pct.textContent = d.scanning ? 'SCAN' : `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
    const S2 = d.known && d.known.structure;
    ui.tempo.textContent = d.scanning ? 'reading fast, muted…' : [d.semis ? `key ${d.semis > 0 ? '+' : ''}${d.semis}` : '', d.phaseErrMs != null ? `lock ${d.phaseErrMs >= 0 ? '+' : ''}${Math.round(d.phaseErrMs)} ms` : '', S2 && S2.drops.length ? `${S2.drops.length} drop${S2.drops.length > 1 ? 's' : ''}` : '', d.mode === 'lite' ? 'basic mode' : ''].filter(Boolean).join(' · ');
    ui.play.textContent = d.playing && !d.scanning ? '❚❚' : '▶'; ui.play.setAttribute('aria-label', d.playing ? 'Pause' : 'Play');
    ui.t.textContent = fmt(d.time); ui.d.textContent = isFinite(d.duration) ? fmt(d.duration) : 'LIVE';
    if (!ui.seeking) { ui.seek.max = isFinite(d.duration) ? d.duration : 1; ui.seek.value = d.time || 0; ui.seek.disabled = !isFinite(d.duration); }
    ui.seek.setAttribute('aria-valuetext', `${fmt(d.time)} of ${fmt(d.duration)}`);
    ui.semis.textContent = d.semis > 0 ? `+${d.semis}` : String(d.semis || 0);
    ui.meter.style.height = `${Math.min(100, Math.round(Math.sqrt(d.level || 0) * 100))}%`;
    ui.prep.disabled = !!d.prepping || d.mode === 'lite' || !!(S2) || !isFinite(d.duration);
    ui.prep.textContent = S2 ? 'READ ✓' : d.prepping ? 'READING' : 'PREP';
    if (document.activeElement !== ui.rate) ui.rate.value = d.scanning ? 1 : d.baseRate || 1;
    if (changed && d.user) {
      ui.fader.value = d.user.fader;
      ui.knobs.forEach((kn) => { const key = kn.dataset.k; kn.value = key === 'filter' ? d.user.filter : d.user.eq[+key.slice(2)]; });
      ui.knobUpd.forEach((f) => f());
      ui.sync.setAttribute('aria-pressed', 'false');
    }
    ui.rate.setAttribute('aria-valuetext', `${pct >= 0 ? '+' : ''}${pct.toFixed(1)} percent`);
  }

  const styleLabel = { drop: 'Drop swap', blend: 'EQ blend', filter: 'Filter sweep', echo: 'Echo out', wash: 'Reverb wash', brake: 'Tape stop', cut: 'Cut', fade: 'Fade', mashup: 'Mashup' };
  function renderMixer() {
    const a = deckState(S.slots.A), b = deckState(S.slots.B), mix = S.mix, off = S.settings.enabled === false;
    const live = deckState(S.masterId);
    const other = [a, b].find((x) => x && x.id !== S.masterId);
    const kA = live && live.heardKey, kB = other && (other.heardKey || (mix && mix.scan && mix.scan.key) || (other.known && other.known.key));
    const c = DSP.compat(kA, kB);
    $('#mKey').textContent = kA ? (kB ? `${kA.camelot} → ${kB.camelot}` : kA.camelot) : '—';
    const bA = live && live.grid && live.grid.heardBpm, bB = other && ((other.grid && other.grid.trackBpm) || (mix && mix.scan && mix.scan.bpm) || (other.known && other.known.bpm));
    $('#mBpm').textContent = bA ? bA.toFixed(1) : '—';
    let match = kA && kB ? c.label : '';
    if (bA && bB) {
      let r = null; for (const m of [1, 2, 0.5]) { const x = (bA * m) / bB; if (r == null || Math.abs(x - 1) < Math.abs(r - 1)) r = x; }
      const p = (r - 1) * 100; match = `${match ? match + ' · ' : ''}tempo ${p >= 0 ? '+' : ''}${p.toFixed(1)}%`;
    }
    $('#mMatch').textContent = match || ' ';
    const mixBtn = $('#mixBtn'), mashBtn = $('#mashBtn');
    const canMix = !off && !mix && live && live.playing && (S.candidates.length || S.nextId);
    mixBtn.disabled = !canMix; mashBtn.disabled = !canMix;
    mixBtn.classList.toggle('busy', !!mix && mix.trigger !== 'mashup');
    const inMash = mix && (mix.phase === 'mashup');
    $('#mashCtl').hidden = !inMash;
    const locked = !!(mix && mix.locked); const lb = $('#lockBtn');
    lb.setAttribute('aria-pressed', String(locked)); lb.textContent = locked ? '🔒 LOCKED' : '🔓 UNLOCKED'; lb.classList.toggle('red', !locked);
    document.body.classList.toggle('mix-locked', locked);
    mashBtn.classList.toggle('red', !!inMash); mashBtn.classList.toggle('busy', !!(mix && mix.trigger === 'mashup'));
    $('#abortBtn').hidden = !mix;
    // progress of the running transition
    const bar = $('#mixProgress');
    if (mix && mix.startEpoch && mix.endEpoch && mix.phase !== 'mashup') bar.style.width = `${Math.max(0, Math.min(100, (now() - mix.startEpoch) / (mix.endEpoch - mix.startEpoch) * 100))}%`;
    else bar.style.width = mix && mix.phase === 'mashup' ? '100%' : '0';
    if (off) return announce('Ralp DJ is off: tabs play normally.');
    if (mix) {
      const ins = deckState(mix.inId), name = ins ? `“${trim(ins.title)}”` : 'next track';
      if (mix.phase === 'scan') announce(ins && ins.ad ? `Waiting for the ad in ${name}…` : `Reading beat and key of ${name}…`);
      else if (mix.phase === 'mashup') announce(`MASHUP with ${name}. Beat- and key-locked. Pick where to go next.`);
      else if (mix.phase === 'ending-mashup') announce('Leaving the mashup on the next phrase…');
      else {
        const p = mix.plan, sBeat = Math.max(0, Math.round((mix.startEpoch - now()) / 1000));
        const extra = [p.sync ? `beat-matched ${((p.rate - 1) * 100 >= 0 ? '+' : '')}${((p.rate - 1) * 100).toFixed(1)}%` : 'no beat-match', p.semis ? `key ${p.semis > 0 ? '+' : ''}${p.semis}` : null, ...(p.notes || [])].filter(Boolean).join(' · ');
        announce(mix.phase === 'mixing' || now() >= mix.startEpoch ? `${styleLabel[p.style] || p.style} into ${name}. ${extra}` : `${styleLabel[p.style] || p.style} into ${name} in ${sBeat}s. ${extra}`);
      }
    } else if (live && live.playing) announce(S.candidates.length || S.nextId ? `LIVE: “${trim(live.title)}”. Press MIX or MASHUP, or start a song in another tab.` : `LIVE: “${trim(live.title)}”. Open another song in a new tab to mix into it.`);
    else announce('Play a song in any tab.');
  }

  function renderNext() {
    const ul = $('#nextList');
    const items = S.decks.filter((d) => d.id !== S.masterId && !(S.mix && S.mix.inId === d.id) && d.duration > 20 && (!d.playing || d.scanning));
    const sig = items.map((d) => [d.id, d.title, S.nextId === d.id, d.ignored, !!(d.known && d.known.structure), d.prepping, d.known && d.known.bpm].join(',')).join('|');
    if (ul._sig === sig) return; ul._sig = sig;
    ul.textContent = '';
    if (!items.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'Open a song in another tab (and pause it) to queue it here.'; ul.appendChild(li); return; }
    const btn = (label, aria, fn, cls = 'pill small') => { const x = document.createElement('button'); x.className = cls; x.textContent = label; x.setAttribute('aria-label', aria); x.onclick = fn; return x; };
    for (const d of items) {
      const li = document.createElement('li'); if (S.nextId === d.id) li.classList.add('cued');
      const img = document.createElement('img'); img.alt = ''; if (d.art) img.src = d.art;
      const t = document.createElement('div'); t.className = 't';
      const tt = document.createElement('div'); tt.textContent = d.title || d.host;
      const sm = document.createElement('small'); sm.textContent = `${d.host} · ${fmt(d.duration)}`;
      const chips = document.createElement('div');
      const chip = (txt, red) => { const c = document.createElement('span'); c.className = red ? 'chip red' : 'chip'; c.textContent = txt; chips.appendChild(c); };
      const k = d.known;
      if (d.ignored) chip('IGNORED', true);
      if (k && k.bpm) chip(`${k.bpm.toFixed(1)} BPM`);
      if (k && k.key) chip(k.key.camelot);
      if (k && k.structure) chip(k.structure.drops.length ? `DROP ${fmt(k.structure.drops[0].t)}` : 'NO DROP', !!k.structure.drops.length);
      if (d.prepping) chip('READING…', true);
      t.append(tt, sm, chips);
      const btns = document.createElement('div'); btns.className = 'btns';
      if (d.ignored) btns.append(btn('USE', `Let Ralp DJ use ${d.title}`, () => send({ type: 'ignoreTab', id: d.id, on: false })));
      else btns.append(
        btn(S.nextId === d.id ? 'CUED' : 'CUE', `Cue ${d.title} as next`, () => send({ type: 'setNext', id: d.id })),
        btn('MIX', `Mix into ${d.title} now`, () => send({ type: 'mixNow', id: d.id }), 'pill small red'),
        btn('MASH', `Mash up ${d.title} with the playing song`, () => send({ type: 'mashup', id: d.id })),
        btn('⊘', `Ignore the tab of ${d.title}`, () => send({ type: 'ignoreTab', id: d.id, on: true }), 'icon small'));
      btns.append(btn('↗', `Go to the tab of ${d.title}`, () => send({ type: 'focus', id: d.id }), 'icon small'));
      li.append(img, t, btns); ul.appendChild(li);
    }
  }

  // ------------------------------------------------------------ animation: platters, beat lights, waves, scope, VU
  let lastT = performance.now();
  function frame(tNow) {
    const dt = (tNow - lastT) / 1000; lastT = tNow;
    if (S) {
      for (const slot of ['A', 'B']) {
        const ui = decksUI[slot], d = deckState(ui.id);
        if (!d) continue;
        if (d.playing) { ui.angle = (ui.angle + dt * 200 * (d.rate || 1)) % 360; ui.vinyl.style.transform = `rotate(${ui.angle}deg)`; }
        const g = d.grid, e = now();
        if (g && d.playing && g.conf > 0.25) {
          const k = Math.floor((e - g.downbeatEpoch) / g.periodMs), frac = ((e - g.downbeatEpoch) / g.periodMs) - k, idx = ((k % 4) + 4) % 4;
          ui.beats.forEach((b, i) => { b.classList.toggle('on', i === idx && frac < 0.35); b.classList.toggle('one', i === 0); });
        } else ui.beats.forEach((b) => b.classList.remove('on'));
        drawWave(ui, d); drawOverview(ui, d);
      }
      drawScope();
      const lv = Math.max(0, ...S.decks.filter((d) => d.playing && !d.scanning).map((d) => d.level || 0));
      const db = 20 * Math.log10(lv + 1e-6); // -20..+3 maps to -45..45 deg
      $('#needle').style.transform = `rotate(${Math.max(-45, Math.min(45, -45 + (db + 20) / 23 * 90))}deg)`;
    }
    requestAnimationFrame(frame);
  }
  function fit(c) { const dpr = window.devicePixelRatio || 1, W = Math.round(c.clientWidth * dpr), H = Math.round(c.clientHeight * dpr); if (W && (c.width !== W || c.height !== H)) { c.width = W; c.height = H; } return { W, H, dpr, x: c.getContext('2d') }; }
  function drawWave(ui, d) {
    const { W, H, dpr, x } = fit(ui.canvas); if (!W) return;
    x.clearRect(0, 0, W, H);
    const w = waves.get(d.id), fps = 86.1 / 3, pxPerSec = W / 8, head = W * 0.8, e = now(), g = d.grid;
    if (g && g.conf > 0.25) for (let k = -40; k <= 12; k++) {
      const tb = g.downbeatEpoch + (Math.floor((e - g.downbeatEpoch) / g.periodMs) + k) * g.periodMs, px = head + ((tb - e) / 1000) * pxPerSec;
      if (px < 0 || px > W) continue;
      const beatNo = Math.round((tb - g.downbeatEpoch) / g.periodMs);
      x.fillStyle = ((beatNo % 4) + 4) % 4 === 0 ? 'rgba(255,255,255,.45)' : 'rgba(255,90,90,.16)';
      x.fillRect(Math.round(px), 0, Math.max(1, dpr), H);
    }
    if (w && w.frames.length) {
      const n = w.frames.length, colW = pxPerSec / fps, behind = d.playing ? (e - w.at) / 1000 : 0, mid = H / 2;
      for (let i = 0; i < n; i++) {
        const f = w.frames[n - 1 - i], px = head - (i / fps + behind) * pxPerSec;
        if (px < -colW) break;
        const draw = (v, col, scale) => { const h = Math.min(1, Math.sqrt(v) * scale) * (H / 2 - 2); x.fillStyle = col; x.fillRect(px, mid - h, Math.ceil(colW), h * 2); };
        draw(f[0] / w.max[0], 'rgba(200,20,30,.95)', 1);
        draw(f[1] / w.max[1], 'rgba(255,90,95,.85)', 0.75);
        draw(f[2] / w.max[2], 'rgba(255,225,225,.9)', 0.45);
      }
    }
    x.fillStyle = '#fff'; x.fillRect(Math.round(head), 0, Math.max(1, 2 * dpr), H);
  }
  // whole-song overview: energy per bar, drops (white), build-ups, intro/outro marks, playhead
  function drawOverview(ui, d) {
    const { W, H, dpr, x } = fit(ui.over); if (!W) return;
    x.clearRect(0, 0, W, H);
    const S2 = d.known && d.known.structure, dur = d.duration;
    if (!isFinite(dur) || dur <= 0) return;
    const X = (t) => (t / dur) * W;
    if (S2) {
      const barSec = S2.period * 4;
      S2.barEnergy.forEach((v, i) => { const t = S2.barStart + i * barSec, h = Math.max(1, v * (H - 4)); x.fillStyle = `rgba(255,${70 + 90 * (1 - v)},${80 + 60 * (1 - v)},.85)`; x.fillRect(X(t), H - 2 - h, Math.max(1, X(barSec) - dpr), h); });
      x.fillStyle = 'rgba(255,255,255,.12)'; x.fillRect(0, 0, X(S2.introEnd), H); x.fillRect(X(S2.outroStart), 0, W - X(S2.outroStart), H);
      for (const dr of S2.drops) {
        if (dr.buildStart != null) { x.fillStyle = 'rgba(255,200,0,.35)'; x.fillRect(X(dr.buildStart), 0, X(dr.t) - X(dr.buildStart), H); }
        x.fillStyle = '#fff'; x.fillRect(X(dr.t) - dpr, 0, 2 * dpr, H);
      }
    } else { x.fillStyle = 'rgba(255,90,90,.25)'; x.fillRect(0, H / 2 - dpr, W, 2 * dpr); }
    x.fillStyle = '#ff4a4f'; x.fillRect(X(d.time || 0) - dpr, 0, 2 * dpr, H);
  }
  function drawScope() {
    const c = $('#scope'), { W, H, dpr, x } = fit(c); if (!W) return;
    x.clearRect(0, 0, W, H);
    const cx = W / 2, cy = H / 2, R = W / 2;
    x.strokeStyle = 'rgba(255,80,80,.18)'; x.lineWidth = dpr;
    for (const r of [0.35, 0.6, 0.85]) { x.beginPath(); x.arc(cx, cy, R * r, 0, Math.PI * 2); x.stroke(); }
    x.beginPath(); x.moveTo(cx - R * 0.85, cy); x.lineTo(cx + R * 0.85, cy); x.stroke();
    // both decks' recent waves as glowing lines (A above, B mirrored), the way a mix scope does
    const draw = (id, dir, alpha) => {
      const w = waves.get(id), d = deckState(id); if (!w || !w.frames.length || !d || !d.playing) return;
      const n = Math.min(w.frames.length, 120);
      for (let layer = 0; layer < 3; layer++) {
        x.beginPath();
        for (let i = 0; i < n; i++) {
          const f = w.frames[w.frames.length - n + i], v = Math.sqrt(f[layer] / w.max[layer]) * [1, 0.8, 0.6][layer];
          const px = cx - R * 0.8 + (i / (n - 1)) * R * 1.6, edge = Math.sin(Math.PI * i / (n - 1));
          const py = cy - dir * v * R * 0.42 * edge * Math.sin(i * 0.9 + layer);
          i ? x.lineTo(px, py) : x.moveTo(px, py);
        }
        x.strokeStyle = `rgba(255,${60 + layer * 60},${70 + layer * 50},${alpha * (1 - layer * 0.25)})`; x.lineWidth = (2 - layer * 0.4) * dpr; x.shadowColor = '#ff2a30'; x.shadowBlur = 10 * dpr; x.stroke();
      }
      x.shadowBlur = 0;
    };
    if (S.slots.A) draw(S.slots.A, 1, 0.9);
    if (S.slots.B) draw(S.slots.B, -1, 0.75);
    // mix progress ring
    const mix = S.mix;
    if (mix && mix.startEpoch && mix.endEpoch) {
      const p = mix.phase === 'mashup' ? 1 : Math.max(0, Math.min(1, (now() - mix.startEpoch) / (mix.endEpoch - mix.startEpoch)));
      x.beginPath(); x.arc(cx, cy, R * 0.93, -Math.PI / 2, -Math.PI / 2 + p * Math.PI * 2);
      x.strokeStyle = '#ff4a4f'; x.lineWidth = 4 * dpr; x.shadowColor = '#ff2a30'; x.shadowBlur = 12 * dpr; x.stroke(); x.shadowBlur = 0;
    }
  }

  connect();
  requestAnimationFrame(frame);
})();
