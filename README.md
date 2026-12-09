# Ralp DJ

A Chrome extension that turns your browser tabs into DJ decks. Play a song in one tab, start another song in a new tab, and Ralp DJ mixes into it the way a DJ would: it reads the new track's **tempo** and **key**, **beat-matches** it, checks the **harmonic match** on the Camelot wheel (shifting the key a semitone or two if they clash), starts it **on the downbeat**, and runs an **EQ blend with a bass swap** before quietly pausing the old tab.

Works on YouTube, YouTube Music, SoundCloud, Bandcamp, Mixcloud and most sites that play audio through a normal `<video>`/`<audio>` element.

![Ralp DJ console](docs/console.png)

## Install (developer mode)

1. `git clone https://github.com/Ralpberry-Labs/ralp-dj`
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, pick the `ralp-dj` folder.
3. Click the Ralp DJ toolbar icon to open the console in the side panel. Use **⤢ Console** for the full-width version.

## Use it

- **Auto-mix:** while a song plays, open a new tab and play another song. The new song stays silent while Ralp DJ fast-scans it (about 9 seconds). Then it mixes in on the next downbeat of the playing song.
- **Mix button / up next:** pause a song in another tab and it shows under *Up next*. Press **MIX** (or <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>M</kbd>) to mix into it.
- **Auto next:** when the playing song nears its end, Ralp DJ mixes into the cued (or most recently opened) tab.
- **Manual decks:** 3-band kill EQ (HI/MID/LOW), filter knob, channel faders, crossfader, tempo fader, SYNC, nudge, key shift ♭/♯, seek. Double-click a knob to reset it.
- **Transitions:** *Auto* picks for you. Otherwise choose EQ blend (bass swap), filter sweep, echo out, cut on the one, or a plain fade, over 2, 4, 8 or 16 bars.

## How it mixes

| Step | What happens |
|---|---|
| Cue | The new tab's audio goes through Web Audio at zero volume. It is scanned at 2× speed with pitch unlocked: tempo doubles exactly, and the notes move up exactly one octave, so the key is unchanged. YouTube ads are waited out, muted. |
| Tempo | Spectral-flux onsets per band, so a bright hi-hat can't drown the kick. Then autocorrelation with a tempo prior, then a fine comb search for the period whose beats line up best. Half-time and double-time are matched too (87 ↔ 174 BPM). |
| Key | A tonal-peak chromagram, correlated against Krumhansl-Kessler and Temperley key profiles. The bass line's tonic breaks ties between relative major and minor. Shown as Camelot code (8A = A minor). |
| Harmonic check | Same key, ±1 on the wheel, or relative major/minor (same number, other letter) mix as-is. Example: **C minor (5A) and E♭ major (5B) share all seven notes**. If keys clash and *Key match* is on, the new track is pitch-shifted ±1–2 semitones to the nearest compatible key. |
| Tempo match | The new track's playback rate is set to the playing track's tempo, with key lock. If that needs more than ±8% (configurable), it doesn't beat-match. It does an echo-out instead, like a DJ would. |
| Start | Playback starts so the new track's first downbeat lands on the playing track's next downbeat. The clocks are shared across tabs. The audio clock is used instead of timers, so background tabs stay on time. |
| Beat lock | While both play, the new deck measures its own beat phase against the other deck's grid. A phase-lock loop nudges its rate (gains tuned in simulation). Typical lock: under 10–15 ms. |
| Transition | Sample-accurate Web Audio automation, e.g. EQ blend: bring B in with the bass killed, swap basses on the half-way downbeat, fade A's highs and level out. Then A is paused and B is the live deck. |
| Level | Loudness of the new track is matched to the playing one (±6 dB). |

## Limits

- **DRM sites** (Spotify, Apple Music, Tidal, Netflix): extensions can't hear their audio, so Ralp DJ can't mix them.
- **Cross-origin audio without CORS:** the deck runs in *basic mode*. Volume crossfades only, no beat-match.
- Key detection is right most of the time but not always. Relative major/minor mix-ups are harmless because they share the same notes. You can shift the key by hand with ♭/♯.
- A key shift stays on for the rest of that song, like a DJ's key-lock shift. ±2 semitones can sound slightly phasey on vocals. Set *Key match* off if you prefer.
- A tab Chrome never showed can't start playing in the background. Open it once, pause it, and it's ready in *Up next*.

## Tests

```bash
npm test
```
```bash
npm install
```
```bash
npm run e2e
```

`npm test` runs the DSP checks: tempo, beat phase, key and Camelot rules on synthetic songs. `npm run e2e` runs real Chrome (muted) with two synthetic tabs, checks the auto-mix and prints the measured beat alignment. `test/youtube-mix.mjs` does the same on two real YouTube videos.

## Prior art and thanks

Mixing ideas from [Mixxx](https://mixxx.org) (sync, key lock, Auto DJ), harmonic mixing on the Camelot wheel ([Mixed In Key](https://mixedinkey.com/camelot-wheel/)), and Krumhansl-Kessler / Temperley key profiles.

MIT License.
