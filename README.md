<div align="center">

<img src="icons/128.png" width="88" alt="Ralp DJ logo">

# Ralp DJ

**An auto-DJ for your browser tabs.** Play a song in one tab, start another in a new tab, and Ralp DJ mixes into it like a real DJ: **beat-matched, key-matched, on the phrase, landing the next song's drop on the beat.** Mash two songs up, roll, scratch, build a drop, add a drum machine.

[![MIT License](https://img.shields.io/badge/license-MIT-a855f7)](LICENSE)
![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)
![No build step](https://img.shields.io/badge/build-none-22c55e)
![Zero runtime deps](https://img.shields.io/badge/runtime%20deps-0-22c55e)
![Web Audio](https://img.shields.io/badge/DSP-Web%20Audio%20%2B%20AudioWorklet-ec4899)

<img src="docs/console.png" alt="The Ralp DJ console: two decks with red-ringed knobs, a round scope showing BPM and key, MIX and MASHUP buttons, transition styles, crossfader, an FX engine with beat effects, loop rolls, scratch, build + drop, vocal cut and a drum machine" width="100%">

<img src="docs/demo.gif" alt="Ralp DJ mixing two tabs: reads 124 BPM in 8A, fast-scans the new tab, slows it 2.4% to match, blends 8A into 8B (relative major/minor) beat-locked within a few milliseconds, then pauses the old tab" width="100%">

<sub>Real recording, sped up: the playing song reads 124 BPM, 8A. The new tab is fast-scanned (127 BPM, 8B), slowed 2.4%, and recognised as a relative-key match. Then comes an 8-bar EQ blend, beat-locked within a few ms, and the old tab is paused. <a href="docs/demo.mp4">MP4 version</a></sub>

</div>

---

## Why

VirtualDJ, Mixxx, Serato and rekordbox are great when your music is files on disk. Most people's music lives in browser tabs: YouTube, SoundCloud, Bandcamp, Mixcloud. Going from one tab to the next is a hard cut or a gap of silence.

Ralp DJ puts a DJ between your tabs. No uploads, no accounts, no servers: all the analysis runs locally in your browser.

## Features

- 🎚️ **Automatic tab-to-tab mixing.** Start a song in a new tab and it mixes in.
- 🥁 **BPM detection and beat-matching.** Multi-band spectral-flux onsets and autocorrelation, with half/double-time matching (87 ↔ 174 BPM).
- 🎹 **Musical key detection.** Chromagram plus Krumhansl-Kessler / Temperley profiles, shown as Camelot codes (8A, 5B…).
- 🎡 **Harmonic mixing on the Camelot wheel.** These mix as-is: the same key, ±1 step, or relative major/minor (C minor ↔ E♭ major). A clashing track is pitch-shifted ±1–2 semitones so it fits.
- 🔒 **Beat-locked across tabs.** A shared clock plus a phase-locked loop keeps the two tracks typically within 10–15 ms.
- 🎛️ **Real DJ transitions.** EQ blend with bass swap, filter sweep, echo out, reverb wash, tape stop, cut on the one, or fade, over 2–16 bars (8 by default), all sample-accurate with equal-power curves.
- ⏯️ **No dead stops.** Pausing the live song fades it out or tape-stops it, and resuming brings it back in smoothly.
- 📃 **Smooth playlists.** When a song changes inside one tab (YouTube autoplay, playlists, SoundCloud), the ending echoes or washes out and the next song fades in.
- 🔊 **Loudness matching** (±6 dB).
- 💥 **Drop swap.** Songs in *Up next* are read ahead (muted, at 8× speed) to find the intro, build-ups, drops, breakdowns and outro. The new song's build-up rides under the old one, the old song builds (riser, rolls, rising filter) and leaves exactly as the new drop hits. Measured: the drop lands within about 25 ms.
- 📐 **Phrase-aware.** Transitions start on 8-bar phrase lines, and auto-next mixes out where the song's outro starts.
- 🧠 **Smart next.** Picks the next tab by key compatibility and tempo, like a DJ choosing the next record.
- 🔗 **Play together (on by default).** Start a second song while one plays and it locks onto the first: same tempo, compatible key, beats in sync, and both keep playing. The lock is compulsory: tempo, nudge, key and sync are frozen until you press **🔒 LOCKED** to unlock; press it again and the new song snaps back onto the beat. Turn **TOGETHER** off to mix out instead (the old song fades and pauses).
- 🎤 **Mashup mode.** Both songs play together, beat- and key-locked: the new song's vocals over the playing song's beat (or the other way round). Then go *into the new song* or *back*, on the phrase.
- 🎛️ **FX engine.** Beat-synced echo, reverb, flanger, phaser and gate; loop rolls (1/4 to 2 beats) and scratching that slip like a CDJ (the song keeps running underneath); build + drop; brake; impact; and seven **drop pads** that land on the next bar: echo out, backspin, bass drop, stutter (1/8 → 1/16 → 1/32), reverb swell, helix rise (a frozen beat pitched up an octave) and reverse; vocal cut / vocals only; a drum machine (4/4, hats, claps, break, trap) locked to the beat grid.
- ⏭️ **Auto next.** When a song nears its end, it mixes into the next tab.
- ⏻ **On/off and ignore.** One button turns Ralp DJ off so every tab plays normally (<kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>), and ⊘ makes it ignore a single tab. YouTube Shorts, TikTok and Instagram Reels are always left alone.
- 🕹️ **A full DJ console** in the side panel: two decks with scrolling waveforms, a whole-song overview with drops marked, 3-band kill EQ, filter, channel faders with meters, crossfader, tempo fader, SYNC, nudge, key ♭/♯, a round mix scope and a VU meter.
- 📺 **Ad-aware on YouTube.** Ads in the incoming tab are waited out silently.
- ⌨️ **Shortcuts:** <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>M</kbd> mixes now, <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>A</kbd> toggles auto-mix, <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> switches Ralp DJ on/off.

Works on **YouTube, YouTube Music, SoundCloud, Bandcamp, Mixcloud** and most sites that play audio through a normal `<video>` or `<audio>` element.

## Install

1. Download the latest [release zip](https://github.com/Ralpberry-Labs/ralp-dj/releases/latest) and unzip it. Or clone it:
   ```bash
   git clone https://github.com/Ralpberry-Labs/ralp-dj
   ```
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and pick the `ralp-dj` folder.
4. Click the Ralp DJ toolbar icon. The console opens in the side panel. **⤢ Console** gives you the full-width version.

Works in Chrome 116+ and other Chromium browsers (Edge, Brave, Arc, Opera).

## Use it

1. Play a song in any tab.
2. Open a new tab and play another song. It stays silent while Ralp DJ fast-scans it (about 9 seconds).
3. Ralp DJ mixes in on the next downbeat, then pauses the first tab.

Other ways to mix:

- **Up next:** pause a song in another tab and it shows up under *Up next*. Press **MIX** or <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>M</kbd>.
- **Auto next:** when the playing song nears its end, Ralp DJ mixes into the cued (or most recently opened) tab.
- **Manual decks:** ride the EQ, filter, faders and crossfader yourself. Double-click a knob to reset it.

## How it mixes

| Step | What happens |
|---|---|
| **Cue** | The new tab's audio goes through Web Audio at zero volume. It is scanned at 2× speed with pitch unlocked: tempo doubles exactly, and the notes move up one octave, so the key is unchanged. |
| **Tempo** | Spectral-flux onsets per band, so a bright hi-hat can't drown out the kick. Then autocorrelation with a tempo prior and a fine comb search for the best-aligned period. |
| **Key** | A tonal-peak chromagram against Krumhansl-Kessler and Temperley profiles. The bass line's tonic breaks ties between relative major and minor. |
| **Harmonic check** | Same key, ±1 on the wheel, or relative major/minor mix as-is. Example: **C minor (5A) and E♭ major (5B) share all seven notes.** Clashing keys are shifted ±1–2 semitones to the nearest compatible key. |
| **Tempo match** | The new track's rate is set to the playing track's tempo, with key lock on. If that needs more than ±8%, it does an echo-out instead, like a DJ would. |
| **Start** | The new track's first downbeat lands on the playing track's next downbeat. The clocks are shared across tabs and driven by the audio clock, so background tabs stay on time. |
| **Beat lock** | A phase-locked loop nudges the new deck's rate to follow the other deck's beat grid. Typical lock: under 10–15 ms. |
| **Transition** | Sample-accurate Web Audio automation. EQ blend: B comes in with its bass killed, the basses swap on the halfway downbeat, and A fades out. Auto picks EQ blend when in sync and in key, filter sweep to hide a key clash, echo out on the beat when tempos are too far apart, and reverb wash when there's no steady beat. Then A is paused. |
| **Level** | The new track's loudness is matched to the playing one (±6 dB). |
| **Read ahead** | While a song plays, the next tab is played muted at 8× (pitch unlocked, band edges scaled by 8). Bass and mid energy per beat give a "what changes here" score over 16/8/4/2-beat windows, the way DJ software finds cue points: a drop is a big rise where the bass comes back after a build. Each drop is pinned to the beat where the bass actually enters, then to an exact beat grid read at 2× around it. The key is read again there, since intros are often just drums. Results are remembered per song. |
| **Drop swap** | Picked by *Auto* when the new song has a drop and the tempos match. The new song starts 16 or 32 beats before its drop, so its build-up plays under the old song with its bass cut; the drop lands on the old song's phrase line, where the old song leaves. |

**Architecture:**
- `src/deck.js` (content script) turns every media element into a deck. It holds the Web Audio graph and analyser, plus an AudioWorklet pitch shifter (`src/worklet.js`).
- `src/background.js` is the conductor that plans each mix.
- `src/panel.*` is the console.
- `src/dsp.js` holds all the DSP: FFT, onsets, tempo, phase, key and Camelot rules. It's shared with the Node tests.

## Ralp DJ vs. desktop DJ software

| | Ralp DJ | VirtualDJ / Mixxx / Serato |
|---|---|---|
| Plays music from | Any browser tab (YouTube, SoundCloud…) | Files on disk / supported services |
| Setup | Load an extension | Install an app, build a library |
| Mixing | Automatic: beat- and key-matched | Manual or Auto DJ |
| Price | Free, MIT | Free (Mixxx) to paid |
| Drops, phrases, cue points | Found automatically (read ahead) | Analysed per track |
| Stems | Centre-channel vocal cut / isolate (real time) | Neural stems |
| Controllers | Not yet | Yes |

## FAQ

**Spotify / Apple Music / Tidal?** No. They use DRM, so no extension can hear their audio. Ralp DJ leaves them alone.

**Does it send my audio anywhere?** No. It makes no network requests at all.

**Why is the new tab silent for a few seconds?** It's being fast-scanned at 2× to read its tempo and key.

**Some sites only crossfade the volume.** That's cross-origin audio without CORS. The browser blocks analysis there, so the deck runs in *basic mode*.

## Limits

- A key shift stays on for the rest of that song. ±2 semitones can sound slightly phasey on vocals. Turn *Key match* off if you prefer.
- A tab Chrome never showed can't start playing in the background. Open it once, pause it, and it's ready in *Up next*.
- YouTube ads in the incoming tab delay the mix until they end. It never clicks *Skip* for you.
- **Stems:** vocal cut and vocals-only use the stereo centre (lead vocals usually sit there). It's instant and runs anywhere, but it isn't neural stem separation. No open, permissively licensed model can separate stems live in a browser yet, and tab audio can't be decoded ahead of time like a file.
- Reading ahead plays the queued tab muted at 8× for a few seconds to a minute. Turn it off in Settings if you'd rather not.
- Scratching works on the last few seconds the deck heard (like slip mode on a CDJ), not on the whole song.

## Development

No build step: edit the files and reload the extension.

```bash
npm test
```
```bash
npm install
```
```bash
npm run e2e
```
```bash
npm run demo
```

- `npm test` runs the DSP checks on synthetic songs with known answers.
- `npm run e2e` runs real Chrome (muted) with two tabs and prints the measured beat alignment.
- `npm run fx` checks soft stops, tape stops, same-tab song changes, and wash and tape-stop transitions.
- `npm run pro` checks read-ahead (drops, key, tempo), drop-swap timing, mashup in/out, every effect pad, ignored tabs, the on/off switch and YouTube Shorts.
- `npm run shot` saves a screenshot of the console with two songs loaded.
- `npm run demo` records the console during a mix.

Pull requests are welcome! Good first areas: key detection, neural stems on WebGPU, MIDI controllers, a Firefox port.

## Thanks

- Ideas from [Mixxx](https://mixxx.org) (sync, key lock, Auto DJ) and VirtualDJ.
- The Camelot wheel ([Mixed In Key](https://mixedinkey.com/camelot-wheel/)).
- Krumhansl-Kessler and Temperley key profiles.

## License

[MIT](LICENSE) © Ralpberry Labs
