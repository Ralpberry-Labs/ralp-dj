/* Ralp DJ console (side panel / full tab). Talks to the conductor over a port. */
(() => {
  'use strict';
  const DSP = window.RalpDSP;
  const $ = (s, r = document) => r.querySelector(s);
  const now = () => performance.timeOrigin + performance.now();
  const fmt = (t) => { if (!isFinite(t) || t < 0) return '0:00'; t = Math.floor(t); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
  let port = null, S = null;
  const waves = new Map(); // deckId -> {frames:[[l,m,h]], max, grid}
  const decksUI = {};

  function connect() {
    port = chrome.runtime.connect({ name: 'panel' });
    port.onMessage.addListener(onMsg);
    port.onDisconnect.addListener(() => setTimeout(connect, 500));
  }
  const send = (m) => { try { port.postMessage(m); } catch { /* reconnecting */ } };
  const deckCmd = (id, cmd) => id && send({ type: 'deck', id, cmd });

  // ------------------------------------------------------------ build decks
  for (const slot of ['A', 'B']) {
    const root = $(`#deck${slot}`);
    root.appendChild($('#deckTpl').content.cloneNode(true));
    root.querySelector('.deck-name').textContent = slot === 'A' ? 'DECK 1' : 'DECK 2';
    const ui = decksUI[slot] = {
      root, id: null, angle: 0,
      title: $('.title', root), artist: $('.artist', root), bpm: $('.bpm b', root), key: $('.key b', root), keyName: $('.key small', root),
      tempo: $('.tempo', root), beats: [...root.querySelectorAll('.beats i')], badge: $('.badge', root), vinyl: $('.vinyl', root), label: $('.vinyl .label', root),
      canvas: $('canvas.wave', root), t: $('.pos .t', root), d: $('.pos .d', root), seek: $('.seek', root), play: $('.play', root), sync: $('.sync', root),
      semis: $('.semis', root), meter: $('.meter div', root), fader: $('.fader', root), rate: $('.rate', root), knobs: [...root.querySelectorAll('.knob input')],
    };
    ui.play.onclick = () => { const st = deckState(ui.id); if (st) deckCmd(ui.id, { type: 'transport', action: st.playing ? 'pause' : 'play' }); };
    ui.sync.onclick = () => { const on = ui.sync.getAttribute('aria-pressed') === 'true'; send({ type: on ? 'unsync' : 'sync', id: ui.id }); ui.sync.setAttribute('aria-pressed', String(!on)); };
    root.querySelectorAll('.nudge').forEach((b) => (b.onclick = () => deckCmd(ui.id, { type: 'nudge', amount: +b.dataset.a })));
    $('.kdown', root).onclick = () => { const st = deckState(ui.id); if (st) deckCmd(ui.id, { type: 'shift', semis: Math.max(-6, (st.semis || 0) - 1) }); };
    $('.kup', root).onclick = () => { const st = deckState(ui.id); if (st) deckCmd(ui.id, { type: 'shift', semis: Math.min(6, (st.semis || 0) + 1) }); };
    $('.goto', root).onclick = () => ui.id && send({ type: 'focus', id: ui.id });
    ui.seek.oninput = () => { ui.seeking = true; };
    ui.seek.onchange = () => { deckCmd(ui.id, { type: 'transport', action: 'seek', time: +ui.seek.value }); ui.seeking = false; };
    ui.fader.oninput = () => deckCmd(ui.id, { type: 'user', key: 'fader', value: +ui.fader.value });
    ui.rate.oninput = () => deckCmd(ui.id, { type: 'rate', rate: +ui.rate.value });
    ui.rate.ondblclick = () => { ui.rate.value = 1; deckCmd(ui.id, { type: 'rate', rate: 1 }); };
    for (const k of ui.knobs) {
      const lab = k.closest('.knob'), name = lab.querySelector('.cap').textContent;
      k.setAttribute('aria-label', `${slot === 'A' ? 'Deck 1' : 'Deck 2'} ${name}`);
      const upd = () => {
        const v = +k.value, min = +k.min, max = +k.max;
        lab.querySelector('.dial').style.setProperty('--a', `${-135 + 270 * (v - min) / (max - min)}deg`);
        lab.classList.toggle('killed', k.dataset.k.startsWith('eq') && v < 0.05);
        k.setAttribute('aria-valuetext', k.dataset.k === 'filter' ? (v < -0.02 ? `low-pass ${Math.round(-v * 100)}%` : v > 0.02 ? `high-pass ${Math.round(v * 100)}%` : 'off') : (v < 0.05 ? 'killed' : `${Math.round(20 * Math.log10(v))} dB`));
      };
      k.oninput = () => {
        upd();
        const key = k.dataset.k;
        if (key === 'filter') deckCmd(ui.id, { type: 'user', key: 'filter', value: +k.value });
        else deckCmd(ui.id, { type: 'user', key: 'eq', band: +key.slice(2), value: +k.value });
      };
      lab.ondblclick = () => { k.value = k.dataset.k === 'filter' ? 0 : 1; k.oninput(); };
      upd();
      ui.knobUpd = ui.knobUpd || []; ui.knobUpd.push(upd);
    }
  }

  // ------------------------------------------------------------ mixer controls
  $('#mixBtn').onclick = () => send({ type: 'mixNow' });
  $('#abortBtn').onclick = () => send({ type: 'abort' });
  $('#xfader').oninput = (e) => send({ type: 'xfader', value: +e.target.value });
  $('#xfader').ondblclick = (e) => { e.target.value = 0.5; send({ type: 'xfader', value: 0.5 }); };
  $('#openFull').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('src/panel.html') });
  const setting = (id, key, conv = (x) => x) => {
    const el = $(id);
    el.onchange = () => send({ type: 'settings', patch: { [key]: el.type === 'checkbox' ? el.checked : conv(el.value) } });
  };
  setting('#autoMix', 'autoMix'); setting('#autoNext', 'autoNext'); setting('#keyMatch', 'keyMatch'); setting('#levelMatch', 'levelMatch');
  setting('#returnTempo', 'returnTempo'); setting('#toasts', 'toasts'); setting('#style', 'style'); setting('#beats', 'beats', Number); setting('#maxTempo', 'maxTempo', Number); setting('#softStop', 'softStop'); setting('#trackFade', 'trackFade');

  // ------------------------------------------------------------ state
  function deckState(id) { return S && id && S.decks.find((d) => d.id === id); }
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
    if (m.type === 'notice') { const n = $('#notice'); n.textContent = m.text; n.hidden = false; clearTimeout(n._t); n._t = setTimeout(() => (n.hidden = true), 5000); return; }
    if (m.type !== 'state') return;
    S = m;
    const st = m.settings;
    for (const [id, key] of [['#autoMix', 'autoMix'], ['#autoNext', 'autoNext'], ['#keyMatch', 'keyMatch'], ['#levelMatch', 'levelMatch'], ['#returnTempo', 'returnTempo'], ['#toasts', 'toasts'], ['#trackFade', 'trackFade']]) $(id).checked = !!st[key];
    if (document.activeElement !== $('#softStop')) $('#softStop').value = st.softStop || 'fade';
    if (document.activeElement !== $('#style')) $('#style').value = st.style;
    if (document.activeElement !== $('#beats')) $('#beats').value = String(st.beats);
    if (document.activeElement !== $('#maxTempo')) $('#maxTempo').value = String(st.maxTempo);
    if (document.activeElement !== $('#xfader')) $('#xfader').value = m.xfader;
    for (const slot of ['A', 'B']) renderDeck(decksUI[slot], deckState(m.slots[slot]));
    renderMixer();
    renderNext();
  }

  function renderDeck(ui, d) {
    const changed = ui.id !== (d && d.id);
    ui.id = d ? d.id : null;
    ui.root.classList.toggle('vacant', !d);
    if (!d) { ui.badge.textContent = ''; ui.badge.className = 'badge'; return; }
    const isMaster = S.masterId === d.id, isIn = S.mix && S.mix.inId === d.id, isOut = S.mix && S.mix.outId === d.id;
    ui.root.classList.toggle('live', isMaster && d.playing);
    ui.root.classList.toggle('incoming', !!isIn);
    let b = '', cls = 'badge';
    if (d.ad) { b = 'AD'; cls += ' scan'; }
    else if (d.scanning) { b = 'READING BEAT'; cls += ' scan'; }
    else if (isIn) { b = S.mix.phase === 'mixing' ? 'MIXING IN' : 'CUED'; cls += ' in'; }
    else if (isOut) { b = 'MIXING OUT'; cls += ' live'; }
    else if (isMaster && d.playing) { b = 'LIVE'; cls += ' live'; }
    else if (d.playing) { b = 'PLAYING'; }
    else if (S.nextId === d.id) { b = 'NEXT'; cls += ' in'; }
    else b = d.ended ? 'ENDED' : 'PAUSED';
    ui.badge.textContent = b; ui.badge.className = cls;
    ui.title.textContent = d.title || d.host; ui.title.title = d.title || '';
    ui.artist.textContent = d.artist || d.host || '';
    if (d.art && ui.artUrl !== d.art) { ui.artUrl = d.art; ui.label.style.backgroundImage = `url("${d.art.replace(/"/g, '')}")`; }
    const g = d.grid;
    const scanBpm = isIn && S.mix.scan && S.mix.scan.bpm;
    ui.bpm.textContent = g ? g.heardBpm.toFixed(1) : scanBpm ? (scanBpm * (d.rate || 1)).toFixed(1) : '—';
    ui.bpm.parentElement.title = g ? `confidence ${Math.round(g.conf * 100)}%` : '';
    const k = d.heardKey || (isIn && S.mix.scan && S.mix.scan.key);
    if (k) {
      ui.key.textContent = k.camelot; ui.keyName.textContent = k.short;
      ui.key.style.background = `hsl(${(k.num - 1) * 30} 70% ${k.letter === 'A' ? 32 : 42}%)`;
    } else { ui.key.textContent = '—'; ui.keyName.textContent = ''; ui.key.style.background = ''; }
    const pct = ((d.rate || 1) - 1) * 100;
    if (d.scanning) ui.tempo.textContent = 'fast-scanning (muted)…'; else ui.tempo.textContent = `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%${d.semis ? ` · key ${d.semis > 0 ? '+' : ''}${d.semis}` : ''}${d.phaseErrMs != null ? ` · lock ${d.phaseErrMs >= 0 ? '+' : ''}${Math.round(d.phaseErrMs)} ms` : ''}${d.mode === 'lite' ? ' · basic mode' : ''}`;
    ui.play.textContent = d.playing ? '❚❚' : '▶'; ui.play.setAttribute('aria-label', d.playing ? 'Pause' : 'Play');
    ui.t.textContent = fmt(d.time); ui.d.textContent = fmt(d.duration);
    if (!ui.seeking) { ui.seek.max = isFinite(d.duration) ? d.duration : 1; ui.seek.value = d.time || 0; }
    ui.seek.setAttribute('aria-valuetext', `${fmt(d.time)} of ${fmt(d.duration)}`);
    ui.semis.textContent = d.semis > 0 ? `+${d.semis}` : String(d.semis || 0);
    ui.meter.style.height = `${Math.min(100, Math.round(Math.sqrt(d.level || 0) * 100))}%`;
    if (document.activeElement !== ui.rate) ui.rate.value = d.baseRate || 1;
    if (changed && d.user) {
      ui.fader.value = d.user.fader;
      ui.knobs.forEach((k) => { const key = k.dataset.k; k.value = key === 'filter' ? d.user.filter : d.user.eq[+key.slice(2)]; });
      ui.knobUpd.forEach((f) => f());
      ui.sync.setAttribute('aria-pressed', 'false');
    }
    ui.rate.setAttribute('aria-valuetext', `${pct >= 0 ? '+' : ''}${pct.toFixed(1)} percent`);
  }

  function renderMixer() {
    const a = deckState(S.slots.A), b = deckState(S.slots.B), mix = S.mix;
    const live = deckState(S.masterId);
    const other = [a, b].find((x) => x && x.id !== S.masterId);
    const kA = live && live.heardKey, kB = other && (other.heardKey || (mix && mix.scan && mix.scan.key));
    const c = DSP.compat(kA, kB);
    $('#mKey').innerHTML = kA && kB ? `${kA.camelot} → ${kB.camelot} <span class="${c.kind === 'clash' ? 'no' : c.kind === 'boost' || c.kind === 'diagonal' ? 'meh' : 'ok'}">${c.label}</span>` : '—';
    const bA = live && live.grid && live.grid.heardBpm, bB = other && ((other.grid && other.grid.trackBpm) || (mix && mix.scan && mix.scan.bpm));
    if (bA && bB) {
      let r = null; for (const m of [1, 2, 0.5]) { const x = (bA * m) / bB; if (r == null || Math.abs(x - 1) < Math.abs(r - 1)) r = x; }
      const p = (r - 1) * 100, ok = Math.abs(p) <= S.settings.maxTempo * 100;
      $('#mTempo').innerHTML = `${bA.toFixed(1)} ↔ ${bB.toFixed(1)} <span class="${ok ? 'ok' : 'no'}">${p >= 0 ? '+' : ''}${p.toFixed(1)}%</span>`;
    } else $('#mTempo').textContent = '—';
    const btn = $('#mixBtn');
    btn.disabled = !!mix || !(live && live.playing) || !(S.candidates.length || S.nextId);
    btn.classList.toggle('busy', !!mix);
    $('#abortBtn').hidden = !mix;
    if (mix) {
      const ins = deckState(mix.inId);
      const name = ins ? `“${trim(ins.title)}”` : 'next track';
      if (mix.phase === 'scan') announce(ins && ins.ad ? `Waiting for the ad in ${name} to finish (skip it to mix sooner)…` : `Reading beat and key of ${name}…`);
      else {
        const p = mix.plan, sBeat = Math.max(0, Math.round((mix.startEpoch - now()) / 1000));
        const label = { blend: 'EQ blend', filter: 'Filter sweep', echo: 'Echo out', wash: 'Reverb wash', brake: 'Tape stop', cut: 'Cut', fade: 'Fade' }[p.style];
        const extra = [p.sync ? `beat-matched ${((p.rate - 1) * 100 >= 0 ? '+' : '')}${((p.rate - 1) * 100).toFixed(1)}%` : 'no beat-match', p.semis ? `key ${p.semis > 0 ? '+' : ''}${p.semis}` : null, ...(p.notes || [])].filter(Boolean).join(' · ');
        announce(mix.phase === 'mixing' || now() >= mix.startEpoch ? `${label} into ${name}. ${extra}` : `${label} into ${name} in ${sBeat}s. ${extra}`);
      }
    } else if (live && live.playing) announce(S.candidates.length || S.nextId ? `Live: “${trim(live.title)}”. Press MIX or start a song in another tab.` : `Live: “${trim(live.title)}”. Open another song in a new tab to mix into it.`);
    else announce('Play a song in any tab.');
  }
  const trim = (t) => (t || '').length > 48 ? t.slice(0, 46) + '…' : (t || '');

  function renderNext() {
    const ul = $('#nextList');
    const items = S.decks.filter((d) => d.id !== S.masterId && !(S.mix && S.mix.inId === d.id) && d.duration > 20 && !d.playing);
    const sig = items.map((d) => d.id + d.title + (S.nextId === d.id)).join('|');
    if (ul._sig === sig) return; ul._sig = sig;
    ul.textContent = '';
    if (!items.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'Open a song in another tab (and pause it) to queue it here.'; ul.appendChild(li); return; }
    for (const d of items) {
      const li = document.createElement('li'); if (S.nextId === d.id) li.classList.add('cued');
      const img = document.createElement('img'); img.alt = ''; if (d.art) img.src = d.art;
      const t = document.createElement('div'); t.className = 't';
      const tt = document.createElement('div'); tt.textContent = d.title || d.host;
      const sm = document.createElement('small'); sm.textContent = `${d.host} · ${fmt(d.duration)}${d.key ? ' · ' + d.key.camelot : ''}`;
      t.append(tt, sm);
      const cue = document.createElement('button'); cue.className = 'small'; cue.textContent = S.nextId === d.id ? 'Cued' : 'Cue';
      cue.setAttribute('aria-label', `Cue ${d.title} as next`); cue.onclick = () => send({ type: 'setNext', id: d.id });
      const mixb = document.createElement('button'); mixb.className = 'small'; mixb.textContent = 'Mix now';
      mixb.setAttribute('aria-label', `Mix into ${d.title} now`); mixb.onclick = () => send({ type: 'mixNow', id: d.id });
      const go = document.createElement('button'); go.className = 'small ghost'; go.textContent = '↗'; go.setAttribute('aria-label', `Go to the tab of ${d.title}`); go.onclick = () => send({ type: 'focus', id: d.id });
      li.append(img, t, cue, mixb, go); ul.appendChild(li);
    }
  }

  // ------------------------------------------------------------ animation: platters, beat lights, waveforms
  let lastT = performance.now();
  function frame(tNow) {
    const dt = (tNow - lastT) / 1000; lastT = tNow;
    if (S) for (const slot of ['A', 'B']) {
      const ui = decksUI[slot], d = deckState(ui.id);
      if (!d) continue;
      if (d.playing) { ui.angle = (ui.angle + dt * 200 * (d.rate || 1)) % 360; ui.vinyl.style.transform = `rotate(${ui.angle}deg)`; }
      const g = d.grid, e = now();
      if (g && d.playing && g.conf > 0.25) {
        const k = Math.floor((e - g.downbeatEpoch) / g.periodMs), frac = ((e - g.downbeatEpoch) / g.periodMs) - k;
        const idx = ((k % 4) + 4) % 4;
        ui.beats.forEach((b, i) => { b.classList.toggle('on', i === idx && frac < 0.35); b.classList.toggle('one', i === 0); });
      } else ui.beats.forEach((b) => b.classList.remove('on'));
      drawWave(ui, d);
    }
    requestAnimationFrame(frame);
  }
  function drawWave(ui, d) {
    const c = ui.canvas, dpr = window.devicePixelRatio || 1, W = Math.round(c.clientWidth * dpr), H = Math.round(c.clientHeight * dpr);
    if (!W) return;
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    const x = c.getContext('2d'); x.clearRect(0, 0, W, H);
    const w = waves.get(d.id);
    const fps = 86.1 / 3; // frames per second of the wave stream (hop/3)
    const pxPerSec = W / 8, head = W * 0.8;
    // beat grid (past and upcoming)
    const g = d.grid, e = now();
    if (g && g.conf > 0.25) {
      const lag = w && w.at ? 0 : 0;
      for (let k = -40; k <= 12; k++) {
        const tb = g.downbeatEpoch + (Math.floor((e - g.downbeatEpoch) / g.periodMs) + k) * g.periodMs;
        const px = head + ((tb - e) / 1000) * pxPerSec - lag;
        if (px < 0 || px > W) continue;
        const beatNo = Math.round((tb - g.downbeatEpoch) / g.periodMs);
        x.fillStyle = ((beatNo % 4) + 4) % 4 === 0 ? 'rgba(255,79,163,.55)' : 'rgba(255,255,255,.12)';
        x.fillRect(Math.round(px), 0, Math.max(1, dpr), H);
      }
    }
    if (w && w.frames.length) {
      const n = w.frames.length, colW = pxPerSec / fps;
      const behind = d.playing ? (e - w.at) / 1000 : 0; // scroll smoothly between updates
      for (let i = 0; i < n; i++) {
        const f = w.frames[n - 1 - i];
        const px = head - (i / fps + behind) * pxPerSec;
        if (px < -colW) break;
        const mid = H / 2;
        const draw = (v, col, scale) => { const h = Math.min(1, Math.sqrt(v) * scale) * (H / 2 - 2); x.fillStyle = col; x.fillRect(px, mid - h, Math.ceil(colW), h * 2); };
        draw(f[0] / w.max[0], 'rgba(255,79,139,.85)', 1);
        draw(f[1] / w.max[1], 'rgba(255,181,71,.8)', 0.75);
        draw(f[2] / w.max[2], 'rgba(126,232,255,.85)', 0.45);
      }
    }
    x.fillStyle = '#fff'; x.fillRect(Math.round(head), 0, Math.max(1, dpr), H);
  }

  connect();
  requestAnimationFrame(frame);
})();
