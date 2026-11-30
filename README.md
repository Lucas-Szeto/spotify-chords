# Spotify Chords

A **Chords** page inside the Spotify desktop app (via Spicetify) that shows Ultimate Guitar
chord sheets for whatever is playing, with transpose, capo, simplify, chord diagrams,
lyric-synced scrolling, recording-tuning detection, and offline prefetching for the playlists
you choose.

![The Chords page following a song, with a chord diagram open](docs/preview.png)

> **Found this in Spicetify Marketplace?** Marketplace can list custom apps but can't install
> them, and this one also needs a small local companion program (it fetches the chord sheets).
> On Windows, with [Node.js 22.13+](https://nodejs.org) installed:
>
> ```powershell
> git clone https://github.com/Lucas-Szeto/spotify-chords
> cd spotify-chords
> npm run setup       # companion dependencies (+ the tuning-detection helper if the .NET 6 SDK is present)
> npm run deploy      # installs the Chords app into Spicetify (Spotify restarts)
> npm run autostart   # runs the companion from the system tray, now and at every login
> ```
>
> To update later: `git pull`, then `npm run setup` and `npm run deploy` again.

```
Spotify + Spicetify  ──  custom-app/chords   (viewer, playlist picker)
          │  http://127.0.0.1:7123
          ▼
companion/  (Node)   ──  fetches UG politely, caches in SQLite, opens Edge for manual picks
```

The companion exists because Spotify's client can't fetch from ultimate-guitar.com directly
(cross-origin rules), and because it keeps the cache and the slow prefetch queue running.

## Setup (Windows)

Requirements: Spotify from spotify.com (not the Microsoft Store version), Node 22.13+, Microsoft Edge,
and optionally the .NET 6 SDK (only to build the small audio helper used by *Detect from song*;
`npm run setup` builds it into `companion\bin` and skips it if the SDK is missing).

1. **Install Spicetify** (PowerShell, per spicetify.app):
   ```powershell
   iwr -useb https://raw.githubusercontent.com/spicetify/cli/main/install.ps1 | iex
   ```
2. **Install dependencies and the Chords app** (from this folder):
   ```powershell
   npm run setup
   npm run deploy
   ```
   `deploy` copies `custom-app/chords` into `%APPDATA%\spicetify\CustomApps\chords`, registers it
   and applies Spicetify; Spotify restarts with a **Chords** entry in its sidebar.
3. **Run the companion from the system tray, starting at login**:
   ```powershell
   npm run autostart
   ```
   This adds a shortcut to your Startup folder and starts the tray app now. The green pick icon
   (possibly under the taskbar's ^ overflow) runs the companion without a console window:
   hover for status; right-click for status, *Restart companion*, *Open log*, *Open project folder*,
   *Start with Windows* (toggle) and *Quit*. It restarts the companion if it crashes, and if you
   already run one yourself (`npm start`) it leaves that alone and takes over when it stops.
   Icon colours: green = running, amber = starting / prefetch paused, grey = stopped.
   Remove with `npm run autostart:remove`. Log: `companion\data\companion.log`.

   To run it in a terminal instead: `npm start`.

After editing `custom-app/chords`, run `npm run deploy` (copies it into Spicetify and re-applies; Spotify restarts).

If the Chords page disappears, run `spicetify apply`; after a Spotify update use `spicetify backup apply`
(it tells you if a backup already exists, in which case plain `apply` is the right one).
If `spicetify` isn't recognized, the terminal predates the install: open a fresh terminal (or restart
the app hosting it), or call `%LOCALAPPDATA%\spicetify\spicetify.exe` directly.

## Using it

- **Now playing**: chords for the current song load automatically (about 2 s the first time, instant after).
  - *Transpose* shifts the key; *Capo* changes which shapes you play. The key readout shows the
    sounding key and the shapes, e.g. `F#m (Em shapes)` at capo 2.
  - Your transpose/capo/simplify/size are saved per song.
  - *Scroll → Follow song* tracks playback. When Spotify has time-synced lyrics for the song, the
    sheet's lyric lines are matched to them (fuzzy, in order) and each match pins a line to a moment,
    so intros, solos and gaps take their real length. Otherwise it estimates: chord diagrams and notes
    before/after the song are skipped, a sung line counts as ~2 bars, an instrumental chord line by
    its chord count (× any `x4`), and `[Chorus x2]` sections count double. The label next to the
    menu says which mode is active. The current line sits mid-screen (and is lit up when synced
    lyrics are available; estimates aren't precise enough to highlight); if it drifts,
    just scroll to the right spot: after a moment that line is pinned to that point in the song
    and following carries on from there (click "N corrections (reset)" to undo).
    Slow/Medium/Fast scroll at a fixed speed.
  - **Tuning** (for recordings that are a few cents sharp or flat): open *Tuning* in the toolbar,
    play the reference tone along with the song and move the slider (±50 cents) until they stop
    wobbling, then tune your guitar to the tone or set your tuner's calibration to the A4 shown.
    The offset is saved per song. (Spotify's audio itself can't be pitch-shifted from Spicetify.)
    **Detect from song** does the measuring for you: while the song plays, the companion records
    10 s of Spotify's audio only (Windows per-app loopback; in memory, never saved), finds the
    strong pitches and measures how far they sit from equal temperament, and offers the result
    with a confidence level and an *Apply* button. Typically within a few cents; best during
    sustained chords, less reliable for drum/speech-heavy parts or out-of-tune ensembles.
  - **Chord diagrams**: hover (or click) any chord. Voicings come from the sheet's own UG
    diagrams, or from the bundled chord library ([chords-db](https://github.com/tombatossals/chords-db),
    MIT) for chords renamed by transpose/capo/simplify. Use ‹ › to flip through voicings. Unusual
    extensions fall back to the basic chord and say so.
- **Other versions**: the UG search results for the song, ranked by vote-weighted rating.
  *Use* switches to a version permanently; *Preview* opens it in the picker browser.
- **Choose in browser**: opens a separate Edge window on UG's search. Browse to any chords page
  and click the green **Use this version** button in the corner; the app updates immediately.
- **Playlists**: tick playlists to prefetch. Songs are fetched one at a time with a 6–10 s gap
  (a 300-song playlist takes roughly an hour the first time; afterwards only new songs).
  Open *Songs* to see what's ready and to pick versions for songs that weren't found.

## Behaviour notes

- Matching requires both the artist and the (cleaned) song title to match, so "Hallelujah" by
  Jeff Buckley won't pick up a Leonard Cohen sheet. Titles are stripped of "- Remastered 2011",
  "(feat. …)", "[Live]" and similar before searching.
- "Not found" songs in prefetched playlists are re-searched after 30 days; now-playing lookups
  re-check them after a week. Your manual picks are never overwritten by automatic matching.
- Only free chord sheets work. UG Pro/Official versions have no text content.
- If UG starts refusing requests, the companion backs off rather than trying to get around it:
  prefetching pauses (15 min, doubling, max 6 h) and now-playing lookups show the error.
  *Choose in browser* still works, since that's you browsing UG yourself.
  *Resume now* on the Playlists page clears the pause.
- Requests to UG are deliberately slow and fixed in code (1.5 s between lookups, 6–10 s between
  prefetches). Please keep it that way in forks.
- Cache, prefs and the picker's browser profile live in `companion/data/`. Delete `chords.db` to start over.
- The companion only listens on 127.0.0.1 and rejects browser requests from origins other than Spotify's.

## Disclaimer

This is an unofficial, personal-use project. It is not affiliated with, endorsed by, or supported
by Spotify, Ultimate Guitar, or Spicetify.

- **Spotify**: Spicetify modifies the Spotify desktop client, which Spotify's Terms of Use don't
  allow. Using it is your choice and your responsibility; the practical cost is usually breakage
  after Spotify updates.
- **Ultimate Guitar**: chord sheets belong to Ultimate Guitar and their contributors, and UG's terms
  don't permit automated access. This repository contains no UG content. The companion fetches
  sheets only for the person running it, slowly, and caches them locally so each sheet is fetched
  once. Don't redistribute your cache, don't remove the rate limits, and consider supporting UG
  (and the transcribers) if you use it regularly.
- **Lyrics** are read from Spotify's own synced-lyrics service only to time the scrolling; they're
  never stored or shown.
- **Audio** for *Detect from song* is captured from your own playback, analysed in memory, and
  discarded.

## License

MIT; see [LICENSE](LICENSE). Bundles chord shapes from
[chords-db](https://github.com/tombatossals/chords-db) (MIT) via npm; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Configuration

| Env var | Default | |
|---|---|---|
| `CHORDS_PORT` | `7123` | If you change it, also change `API` at the top of `custom-app/chords/index.js`. |
| `CHORDS_DATA_DIR` | `companion/data` | |
| `CHORDS_DEV_ORIGIN` | unset | Extra allowed origin, for testing the app outside Spotify. |
