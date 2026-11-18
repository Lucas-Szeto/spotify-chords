// Chords — Spicetify custom app.
// Shows Ultimate Guitar chord sheets for the playing song with transpose/capo,
// lets you pick other versions, and prefetches chosen playlists via the local companion.

var SpotifyChords = SpotifyChords || (function () {
  const API = 'http://127.0.0.1:7123/api';
  const LIKED_URI = 'spotify:collection:tracks';

  // =========================================================================
  // Chord logic (pure; no Spicetify dependencies)
  // =========================================================================
  const SHARPS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const FLATS = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
  const NOTE = { C: 0, 'B#': 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, Fb: 4, 'E#': 5, F: 5,
    'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11, Cb: 11 };
  const FLAT_MAJOR = new Set([5, 10, 3, 8, 1]);   // F Bb Eb Ab Db
  const FLAT_MINOR = new Set([2, 7, 0, 5, 10, 3]); // Dm Gm Cm Fm Bbm Ebm
  const CHORD_RE = /^([A-G][#b]?)([^/]*)(?:\/([A-G][#b]?))?(.*)$/;
  const mod12 = (n) => ((n % 12) + 12) % 12;

  function parseKey(key) {
    const m = String(key || '').trim().match(/^([A-G][#b]?)(m(?!aj))?/);
    if (!m || NOTE[m[1]] == null) return null;
    return { root: NOTE[m[1]], minor: !!m[2] };
  }

  function keyName(key, useFlats) {
    return key ? (useFlats ? FLATS : SHARPS)[key.root] + (key.minor ? 'm' : '') : '';
  }

  function shiftKey(key, semis) {
    return key ? { root: mod12(key.root + semis), minor: key.minor } : null;
  }

  function prefersFlats(key) {
    return !!key && (key.minor ? FLAT_MINOR : FLAT_MAJOR).has(key.root);
  }

  /**
   * Key of the chords as written. UG's tonality is the *sounding* key, so with a capo the
   * written shapes are tonality - capo. Without a tonality, fall back to the first chord.
   */
  function writtenKey(tab) {
    const k = parseKey(tab && tab.tonality);
    if (k) return shiftKey(k, -((tab && tab.capo) || 0));
    const first = String((tab && tab.content) || '').match(/\[ch\](.*?)\[\/ch\]/);
    return first ? parseKey(first[1]) : null;
  }

  function shiftNote(n, semis, useFlats) {
    const i = NOTE[n];
    return i == null ? n : (useFlats ? FLATS : SHARPS)[mod12(i + semis)];
  }

  function transformChord(chord, semis, useFlats, simplify) {
    const m = chord.match(CHORD_RE);
    if (!m) return chord;
    let [, root, quality, bass, rest] = m;
    if (simplify) {
      quality = /^m(?!aj)/.test(quality) ? 'm' : '';
      bass = null;
      rest = '';
    }
    let out = shiftNote(root, semis, useFlats) + quality;
    if (bass) out += '/' + shiftNote(bass, semis, useFlats);
    return out + rest;
  }

  /**
   * The written chords are shapes played with UG's capo (tab.capo). The song sounds at
   * written + tab.capo. With the user's transpose t and capo c, the shapes to play are
   * written + tab.capo + t - c.
   */
  function computeView(tab, prefs) {
    const origCapo = (tab && tab.capo) || 0;
    const base = writtenKey(tab);
    const soundingKey = shiftKey(base, origCapo + prefs.transpose);
    const shift = origCapo + prefs.transpose - prefs.capo;
    const shapeKey = shiftKey(base, shift);
    const useFlats = shapeKey ? prefersFlats(shapeKey) : /\[ch\][A-G]b/.test((tab && tab.content) || '');
    return {
      shift,
      useFlats,
      soundingKey: keyName(soundingKey, prefersFlats(soundingKey)),
      shapeKey: keyName(shapeKey, useFlats),
    };
  }

  /** Remove up to `n` spaces from the end of `text`, keeping one separator if requested. */
  function eatSpaces(text, n, keepOne) {
    const trailing = text.length - text.trimEnd().length;
    const allSpace = trailing === text.length;
    const removable = Math.max(0, trailing - (allSpace && keepOne ? 1 : 0));
    return text.slice(0, text.length - Math.min(n, removable));
  }

  /**
   * Split one line of UG markup into [{text}|{chord}] parts. When a transposed chord gets
   * longer (A -> Bb), the following spaces absorb the difference so lyrics stay aligned.
   */
  function parseLine(line, xf) {
    const parts = [];
    const re = /\[ch\](.*?)\[\/ch\]/g;
    let last = 0;
    let drift = 0; // output columns minus original columns
    const pushText = (raw, isTail) => {
      let text = raw;
      if (drift > 0 && !isTail) {
        const before = text.length;
        text = eatSpaces(text, drift, parts.length > 0);
        drift -= before - text.length;
      } else if (drift < 0 && !isTail && parts.length > 0) {
        text = text + ' '.repeat(-drift);
        drift = 0;
      }
      if (text) parts.push({ text });
    };
    let m;
    while ((m = re.exec(line))) {
      pushText(line.slice(last, m.index), false);
      const chord = xf(m[1]);
      parts.push({ chord });
      drift += chord.length - m[1].length;
      last = m.index + m[0].length;
    }
    pushText(line.slice(last), true);
    return parts;
  }

  function parseSheet(content, xf) {
    return String(content || '')
      .replace(/\r\n?/g, '\n')
      .replace(/\[\/?tab\]/g, '')
      .split('\n')
      .map((line) => {
        if (/^\s*\[[^\]]+\]\s*$/.test(line) && !/\[ch\]/.test(line)) return { section: line.trim().slice(1, -1) };
        return { parts: parseLine(line, xf), hasChords: /\[ch\]/.test(line) };
      });
  }

  // =========================================================================
  // Follow-song timeline (pure)
  //
  // Maps playback time -> a fractional line index in the sheet. Each line gets a
  // weight ~ how long it takes to play (a sung line = 1, a bar of instrumental
  // chords = 0.5, notes/diagrams = 0). Time is mapped onto cumulative weight
  // through anchor points: always (0, start) and (duration, end), plus one per
  // lyric line matched against Spotify's time-synced lyrics when available.
  // =========================================================================
  const DIAGRAM_RE = /^\S+\s+[x0-9](?:[-\s]?[x0-9]{1,2}){5}\b/i;          // "Em7  0-2-2-0-3-3", "A7sus4 x02033"
  const TAB_STAFF_RE = /^\s*[a-gA-G]?[#b]?\s*\|?[-0-9|hpbrx\/\\~()^.]{8,}/;  // "e|---0---3---|"
  const W = { sung: 1, bar: 0.5, blank: 0.15, staff: 0.35 };

  function repeatCount(s) {
    const m = String(s || '').match(/(?:^|[\s(\[])x\s*(\d{1,2})\b|\b(\d{1,2})\s*x(?:\b|$)|\((\d{1,2})\s*times\)/i);
    const n = m ? +(m[1] || m[2] || m[3]) : 1;
    return Math.min(Math.max(n || 1, 1), 8);
  }

  const wordCount = (s) => (String(s).match(/[A-Za-zÀ-ɏ']{2,}/g) || []).length;

  /** Classify parsed sheet lines (from parseSheet) and find where the song itself starts/ends. */
  function classifyLines(lines) {
    const info = lines.map((l) => {
      if (l.section != null) return { kind: 'section', rep: repeatCount(l.section) };
      const text = l.parts.map((p) => (p.chord != null ? p.chord : p.text)).join('');
      const trimmed = text.trim();
      if (!trimmed) return { kind: 'blank' };
      if (l.hasChords) {
        if (DIAGRAM_RE.test(trimmed)) return { kind: 'diagram' };
        const plain = l.parts.filter((p) => p.text != null).map((p) => p.text).join(' ');
        if (wordCount(plain) >= 5) return { kind: 'text', text: plain }; // prose that mentions a chord
        return { kind: 'chords', chords: l.parts.filter((p) => p.chord != null).length, rep: repeatCount(plain) };
      }
      if (TAB_STAFF_RE.test(trimmed) && wordCount(trimmed) === 0) return { kind: 'staff' };
      return { kind: 'text', text: trimmed };
    });
    let start = info.findIndex((x) => x.kind === 'section' || x.kind === 'chords');
    if (start < 0) start = 0;
    let end = -1;
    info.forEach((x, i) => { if (x.kind === 'chords') end = i; });
    if (end < 0) end = info.length - 1;
    else if (info[end + 1] && info[end + 1].kind === 'text') end += 1; // lyric under the last chords
    return { info, start, end };
  }

  /** Per-line weights and cumulative weight (cum[i] = weight before line i). */
  function weighLines(lines) {
    const { info, start, end } = classifyLines(lines);
    const weights = info.map(() => 0);
    const top = info.map((_, i) => i); // first display line of each line's block (chords above a lyric)
    const lyricIdx = [];       // { line, anchor } sung lines usable for lyric matching
    let sectionRep = 1;
    for (let i = start; i <= end; i++) {
      const x = info[i];
      if (x.kind === 'section') { sectionRep = Math.min(x.rep, 4); continue; }
      let w = 0;
      if (x.kind === 'text') {
        w = W.sung;
        const above = info[i - 1];
        if (above && above.kind === 'chords' && i - 1 >= start) top[i] = i - 1;
        lyricIdx.push({ line: i, anchor: top[i], text: x.text });
      } else if (x.kind === 'chords') {
        const below = info[i + 1];
        const pairedWithLyric = below && below.kind === 'text' && i + 1 <= end;
        w = pairedWithLyric ? 0 : Math.min(8, Math.max(1, x.chords) * x.rep) * W.bar;
      } else if (x.kind === 'blank') w = W.blank;
      else if (x.kind === 'staff') w = W.staff;
      weights[i] = w * sectionRep;
    }
    const cum = [0];
    for (let i = 0; i < weights.length; i++) cum.push(cum[i] + weights[i]);
    return { weights, top, cum, total: cum[cum.length - 1], start, end, lyricIdx };
  }

  // ---- lyric alignment ------------------------------------------------------

  const tokens = (s) => String(s || '').toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9À-ɏ]+/g, ' ')
    .trim().split(' ').filter(Boolean);

  function dice(a, b) {
    if (!a.length || !b.length) return 0;
    const counts = new Map();
    a.forEach((t) => counts.set(t, (counts.get(t) || 0) + 1));
    let common = 0;
    b.forEach((t) => {
      const c = counts.get(t);
      if (c) { common++; counts.set(t, c - 1); }
    });
    return (2 * common) / (a.length + b.length);
  }

  /**
   * Order-preserving best matching between sheet lyric lines and synced lyric lines
   * (dynamic programming, like a weighted LCS). Returns [{ug, sp, score}] pairs.
   */
  function alignLyrics(ugLines, spLines, minScore = 0.55) {
    const A = ugLines.map((l) => tokens(l.text));
    const B = spLines.map((l) => tokens(l.words));
    const n = A.length;
    const m = B.length;
    const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
    const sim = (i, j) => {
      if (A[i].length < 2 || B[j].length < 2) return 0;
      const s = dice(A[i], B[j]);
      return s >= minScore ? s : 0;
    };
    for (let i = 1; i <= n; i++) {
      for (let j = 1; j <= m; j++) {
        const s = sim(i - 1, j - 1);
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1], s ? dp[i - 1][j - 1] + s : 0);
      }
    }
    const pairs = [];
    for (let i = n, j = m; i > 0 && j > 0;) {
      const s = sim(i - 1, j - 1);
      if (s && Math.abs(dp[i][j] - (dp[i - 1][j - 1] + s)) < 1e-9) {
        pairs.push({ ug: i - 1, sp: j - 1, score: s });
        i--; j--;
      } else if (dp[i - 1][j] >= dp[i][j - 1]) i--;
      else j--;
    }
    return pairs.reverse();
  }

  /**
   * @param lines  parseSheet() output
   * @param synced optional [{ startTimeMs, words }] from Spotify
   */
  function buildTimeline(lines, synced) {
    const wl = weighLines(lines);
    const anchors = [];
    let matched = 0;
    if (synced && synced.length && wl.lyricIdx.length) {
      const sp = synced.filter((l) => l.words && tokens(l.words).length);
      const pairs = alignLyrics(wl.lyricIdx, sp);
      let lastT = 0;
      let lastW = -1;
      for (const p of pairs) {
        const t = Number(sp[p.sp].startTimeMs);
        const w = wl.cum[wl.lyricIdx[p.ug].anchor];
        if (!(t > lastT && w > lastW)) continue; // keep strictly increasing in both
        anchors.push({ t, w });
        lastT = t;
        lastW = w;
      }
      matched = anchors.length;
      if (matched < 3) anchors.length = 0; // too little evidence: estimate instead
    }
    return { ...wl, anchors, source: anchors.length ? 'lyrics' : 'estimate', matched: anchors.length ? matched : 0 };
  }

  /** Fractional line index to show at playback time t (ms). */
  function positionAt(tl, t, durationMs) {
    const pts = [{ t: 0, w: tl.cum[tl.start] }, ...tl.anchors, { t: Math.max(durationMs, 1), w: tl.cum[tl.end + 1] }]
      .filter((p, i, arr) => i === 0 || (p.t > arr[i - 1].t && p.w >= arr[i - 1].w));
    let k = 0;
    while (k < pts.length - 2 && t >= pts[k + 1].t) k++;
    const a = pts[k];
    const b = pts[k + 1] || a;
    const f = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0;
    const w = a.w + f * (b.w - a.w);
    // cumulative weight -> line index (+ fraction through that line)
    let i = tl.start;
    while (i < tl.end && tl.cum[i + 1] <= w) i++;
    const lw = tl.weights[i];
    const frac = lw > 0 ? Math.min(1, (w - tl.cum[i]) / lw) : 0;
    const blockTop = tl.top[i]; // a chord+lyric pair scrolls through as one block
    return blockTop + frac * (i + 1 - blockTop);
  }

  const chords = {
    parseKey, transformChord, computeView, parseLine, parseSheet,
    classifyLines, weighLines, alignLyrics, buildTimeline, positionAt,
  };

  // =========================================================================
  // Companion API + event bus
  // =========================================================================
  async function api(path, opts = {}) {
    const res = await fetch(API + path, {
      method: opts.method || 'GET',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Companion error (HTTP ${res.status})`);
    return data;
  }
  const enc = encodeURIComponent;
  const bus = new EventTarget();

  // =========================================================================
  // Spotify data
  // =========================================================================
  function toTrack(it) {
    if (!it || typeof it.uri !== 'string') return null;
    if (!it.uri.startsWith('spotify:track:') && !it.uri.startsWith('spotify:local:')) return null;
    const md = it.metadata || {};
    const title = it.name || md.title;
    if (!title) return null;
    let artists = (it.artists || []).map((a) => a && a.name).filter(Boolean);
    if (!artists.length) artists = [md.artist_name, md['artist_name:1'], md['artist_name:2']].filter(Boolean);
    return { uri: it.uri, title, artists, album: (it.album && it.album.name) || md.album_title || '' };
  }

  function readNowPlaying() {
    const d = Spicetify.Player && Spicetify.Player.data;
    return toTrack(d && (d.item || d.track));
  }

  async function listSpotifyPlaylists() {
    const out = [{ uri: LIKED_URI, name: 'Liked Songs', folder: null }];
    try {
      const root = await Spicetify.Platform.RootlistAPI.getContents();
      const walk = (items, folder) => (items || []).forEach((i) => {
        if (i.type === 'folder') walk(i.items, i.name);
        else if (i.type === 'playlist') out.push({ uri: i.uri, name: i.name, folder });
      });
      walk(root.items, null);
    } catch (e) {
      const r = await Spicetify.CosmosAsync.get('https://api.spotify.com/v1/me/playlists?limit=50');
      (r.items || []).forEach((p) => out.push({ uri: p.uri, name: p.name, folder: null }));
    }
    return out;
  }

  async function pageThrough(fetchPage) {
    const out = [];
    for (let offset = 0; offset < 20000;) {
      const r = await fetchPage(offset);
      const items = (r && r.items) || [];
      items.forEach((it) => {
        const t = toTrack(it.track || it.item || it);
        if (t) out.push(t);
      });
      offset += items.length;
      if (!items.length || offset >= ((r && r.totalLength) || 0)) break;
    }
    return out;
  }

  async function readPlaylistTracks(uri) {
    const P = Spicetify.Platform || {};
    if (uri === LIKED_URI) {
      try {
        return await pageThrough((offset) => P.LibraryAPI.getTracks({ offset, limit: 200 }));
      } catch (e) {
        return webApiTracks('https://api.spotify.com/v1/me/tracks?limit=50');
      }
    }
    try {
      return await pageThrough((offset) => P.PlaylistAPI.getContents(uri, { offset, limit: 200 }));
    } catch (e) {
      return webApiTracks(`https://api.spotify.com/v1/playlists/${uri.split(':').pop()}/tracks?limit=100`);
    }
  }

  async function webApiTracks(url) {
    const out = [];
    while (url) {
      const r = await Spicetify.CosmosAsync.get(url);
      (r.items || []).forEach((i) => {
        const t = toTrack(i.track);
        if (t) out.push(t);
      });
      url = r.next;
    }
    return out;
  }

  async function syncPlaylist(pl) {
    const tracks = await readPlaylistTracks(pl.uri);
    await api(`/playlists/${enc(pl.uri)}`, { method: 'PUT', body: { name: pl.name, tracks } });
    return tracks.length;
  }

  // Spotify's own time-synced lyrics (unofficial endpoint, same one lyrics-plus uses).
  // Resolves to [{ startTimeMs, words }] or null when the song has no line-synced lyrics.
  const lyricsCache = new Map();
  async function fetchSyncedLyrics(uri) {
    if (!uri || !uri.startsWith('spotify:track:')) return null;
    if (lyricsCache.has(uri)) return lyricsCache.get(uri);
    const id = uri.split(':')[2];
    try {
      const r = await Spicetify.CosmosAsync.get(
        `https://spclient.wg.spotify.com/color-lyrics/v2/track/${id}?format=json&vocalRemoval=false&market=from_token`);
      const ly = r && r.lyrics;
      const lines = ly && ly.syncType === 'LINE_SYNCED' && Array.isArray(ly.lines)
        ? ly.lines.map((l) => ({ startTimeMs: Number(l.startTimeMs), words: l.words || '' }))
        : null;
      lyricsCache.set(uri, lines);
      return lines;
    } catch (e) {
      // 404 = no lyrics for this track; anything else may be transient, so don't cache it.
      const notFound = /404|not found/i.test(String((e && (e.message || e.status)) || ''));
      if (notFound) lyricsCache.set(uri, null);
      console.info('[chords] synced lyrics unavailable:', e && (e.message || e));
      return null;
    }
  }

  let syncedThisSession = false;
  async function syncSelectedOnce() {
    if (syncedThisSession) return;
    syncedThisSession = true;
    try {
      const { playlists } = await api('/playlists');
      for (const pl of playlists) await syncPlaylist(pl).catch((e) => console.warn('[chords] sync failed', pl.name, e));
    } catch (e) {
      syncedThisSession = false;
    }
  }

  // =========================================================================
  // UI
  // =========================================================================
  const React = Spicetify.React;
  const { useState, useEffect, useRef, useCallback, useMemo } = React;
  const h = React.createElement;

  function useBus(name, handler) {
    const ref = useRef(handler);
    ref.current = handler;
    useEffect(() => {
      const f = (e) => ref.current(e.detail);
      bus.addEventListener(name, f);
      return () => bus.removeEventListener(name, f);
    }, [name]);
  }

  function useCompanionEvents() {
    const [online, setOnline] = useState(null);
    useEffect(() => {
      let es;
      let timer;
      let closed = false;
      const connect = () => {
        es = new EventSource(API + '/events');
        es.onopen = () => setOnline(true);
        es.onerror = () => {
          setOnline(false);
          es.close();
          if (!closed) timer = setTimeout(connect, 3000);
        };
        ['track', 'queue'].forEach((n) => es.addEventListener(n, (e) => {
          bus.dispatchEvent(new CustomEvent(n, { detail: JSON.parse(e.data) }));
        }));
      };
      connect();
      return () => {
        closed = true;
        clearTimeout(timer);
        if (es) es.close();
      };
    }, []);
    return online;
  }

  function useNowPlaying() {
    const [track, setTrack] = useState(readNowPlaying);
    useEffect(() => {
      const update = () => setTrack(readNowPlaying());
      const delayed = () => {
        update();
        setTimeout(update, 400); // metadata can lag the event slightly
      };
      Spicetify.Player.addEventListener('songchange', delayed);
      return () => Spicetify.Player.removeEventListener('songchange', delayed);
    }, []);
    return track;
  }

  const Btn = ({ onClick, children, primary, disabled, title, small }) =>
    h('button', {
      className: `sc-btn${primary ? ' sc-btn-primary' : ''}${small ? ' sc-btn-small' : ''}`,
      onClick, disabled, title,
    }, children);

  const Stepper = ({ label, value, display, onChange, min, max }) =>
    h('div', { className: 'sc-stepper' },
      h('span', { className: 'sc-label' }, label),
      h('button', { className: 'sc-step', onClick: () => onChange(Math.max(min, value - 1)), disabled: value <= min }, '−'),
      h('span', { className: 'sc-value' }, display),
      h('button', { className: 'sc-step', onClick: () => onChange(Math.min(max, value + 1)), disabled: value >= max }, '+'));

  function toast(msg, isError) {
    if (Spicetify.showNotification) Spicetify.showNotification(msg, !!isError);
  }

  function stars(rating, votes) {
    if (!rating) return '';
    return `★ ${Number(rating).toFixed(1)}${votes != null ? ` (${Number(votes).toLocaleString()})` : ''}`;
  }

  // ---- Sheet ---------------------------------------------------------------

  function Sheet({ tab, prefs, view }) {
    const lines = useMemo(
      () => parseSheet(tab.content, (c) => transformChord(c, view.shift, view.useFlats, prefs.simplify)),
      [tab.content, view.shift, view.useFlats, prefs.simplify]);
    return h('div', { className: 'sc-sheet', style: { fontSize: prefs.fontSize + 'px' } },
      lines.map((l, i) => l.section != null
        ? h('div', { key: i, className: 'sc-section' }, l.section)
        : h('div', { key: i, className: l.hasChords ? 'sc-line sc-chordline' : 'sc-line' },
          l.parts.length ? l.parts.map((p, j) => p.chord != null
            ? h('span', { key: j, className: 'sc-chord' }, p.chord)
            : h('span', { key: j }, p.text)) : ' ')));
  }

  function scrollParentOf(el) {
    for (let n = el && el.parentElement; n; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (/(auto|scroll)/.test(s.overflowY) && n.scrollHeight > n.clientHeight) return n;
    }
    return document.scrollingElement;
  }

  const FOLLOW_LEAD_MS = 1200; // show a line slightly before it's sung

  function useAutoScroll(ref, mode, contentKey, timeline) {
    useEffect(() => {
      if (mode === 'off' || !ref.current) return undefined;
      const parent = scrollParentOf(ref.current);
      if (mode === 'follow') {
        if (!timeline) return undefined;
        const isDoc = parent === document.scrollingElement;
        let raf;
        const step = () => {
          const sheet = ref.current && ref.current.querySelector('.sc-sheet');
          const dur = Spicetify.Player.getDuration();
          if (sheet && sheet.children.length && dur && Spicetify.Player.isPlaying()) {
            const rows = sheet.children;
            const pos = positionAt(timeline, Spicetify.Player.getProgress() + FOLLOW_LEAD_MS, dur);
            const i = Math.min(Math.floor(pos), rows.length - 1);
            const r = rows[i].getBoundingClientRect();
            const nextTop = rows[i + 1] ? rows[i + 1].getBoundingClientRect().top : r.bottom;
            const y = r.top + (pos - i) * (nextTop - r.top);
            const parentTop = isDoc ? 0 : parent.getBoundingClientRect().top;
            const target = Math.max(0, parent.scrollTop + (y - parentTop) - parent.clientHeight * 0.35);
            const diff = target - parent.scrollTop;
            if (Math.abs(diff) > parent.clientHeight * 1.5) parent.scrollTop = target; // seek: jump
            else if (Math.abs(diff) > 2) parent.scrollTop += Math.sign(diff) * Math.max(1, Math.abs(diff) * 0.06);
          }
          raf = requestAnimationFrame(step);
        };
        raf = requestAnimationFrame(step);
        return () => cancelAnimationFrame(raf);
      }
      const pxPerSec = { slow: 12, medium: 22, fast: 36 }[mode] || 20;
      let raf;
      let lastT = performance.now();
      let carry = 0;
      const step = (t) => {
        carry += ((t - lastT) / 1000) * pxPerSec;
        lastT = t;
        if (carry >= 1) {
          parent.scrollTop += Math.floor(carry);
          carry -= Math.floor(carry);
        }
        raf = requestAnimationFrame(step);
      };
      raf = requestAnimationFrame(step);
      return () => cancelAnimationFrame(raf);
    }, [mode, ref, contentKey, timeline]);
  }

  // ---- Versions panel --------------------------------------------------------

  function Versions({ track, currentId, onChosen, onPickInBrowser }) {
    const [data, setData] = useState(null);
    const [err, setErr] = useState(null);
    const [busy, setBusy] = useState(null);
    const load = useCallback((refresh) => {
      setErr(null);
      setData(null);
      api(`/tracks/${enc(track.uri)}/candidates${refresh ? '?refresh=1' : ''}`).then(setData, (e) => setErr(e.message));
    }, [track.uri]);
    useEffect(() => load(false), [load]);

    const use = async (c) => {
      setBusy(c.id);
      try {
        onChosen(await api(`/tracks/${enc(track.uri)}/select`, { method: 'POST', body: { url: c.url } }));
      } catch (e) {
        toast(e.message, true);
      }
      setBusy(null);
    };

    return h('div', { className: 'sc-panel' },
      h('div', { className: 'sc-panel-head' },
        h('strong', null, 'Chord versions on Ultimate Guitar'),
        h('div', { className: 'sc-row' },
          h(Btn, { small: true, onClick: () => load(true) }, 'Search again'),
          h(Btn, { small: true, onClick: () => onPickInBrowser() }, 'Browse UG…'))),
      err && h('div', { className: 'sc-error' }, err),
      !data && !err && h('div', { className: 'sc-muted' }, 'Searching…'),
      data && !data.candidates.length && h('div', { className: 'sc-muted' }, 'No free chord sheets found. Try “Browse UG…”.'),
      data && h('div', { className: 'sc-versions' }, data.candidates.map((c) => {
        const current = c.id === (currentId ?? data.currentId);
        return h('div', { key: c.id, className: `sc-version${current ? ' is-current' : ''}` },
          h('div', { className: 'sc-version-main' },
            h('div', null, `${c.song} — ${c.artist}`, !c.match && h('span', { className: 'sc-badge' }, 'different song?')),
            h('div', { className: 'sc-muted' }, [`Version ${c.version}`, stars(c.rating, c.votes), c.tonality && `Key ${c.tonality}`].filter(Boolean).join(' · '))),
          current ? h('span', { className: 'sc-badge sc-badge-ok' }, 'Showing')
            : h('div', { className: 'sc-row' },
              h(Btn, { small: true, onClick: () => onPickInBrowser(c.url), title: 'Open this version in the browser' }, 'Preview'),
              h(Btn, { small: true, primary: true, disabled: busy != null, onClick: () => use(c) }, busy === c.id ? 'Saving…' : 'Use')));
      })));
  }

  // ---- Viewer ----------------------------------------------------------------

  const DEFAULT_PREFS = { transpose: 0, capo: null, simplify: false, fontSize: 15 };

  function Viewer({ track, online, isNowPlaying, onBackToNow }) {
    const [rec, setRec] = useState(null);
    const [loading, setLoading] = useState(false);
    const [err, setErr] = useState(null);
    const [prefs, setPrefs] = useState(DEFAULT_PREFS);
    const [showVersions, setShowVersions] = useState(false);
    const [scrollMode, setScrollMode] = useState('off');
    const sheetRef = useRef(null);
    const saveTimer = useRef(null);

    // Follow song: only meaningful for the track that's actually playing.
    const sheetContent = rec && rec.status === 'ok' && rec.tab ? rec.tab.content : null;
    const following = scrollMode === 'follow' && !!isNowPlaying && !!sheetContent;
    const [synced, setSynced] = useState(undefined); // undefined = loading, null = none
    useEffect(() => {
      setSynced(undefined);
      if (!following || !track) return undefined;
      let alive = true;
      fetchSyncedLyrics(track.uri).then((l) => { if (alive) setSynced(l); });
      return () => { alive = false; };
    }, [following, track && track.uri]);
    const timeline = useMemo(
      () => (following ? buildTimeline(parseSheet(sheetContent, (c) => c), synced || null) : null),
      [following, sheetContent, synced]);
    const effectiveScroll = scrollMode === 'follow' && !following ? 'off' : scrollMode;
    useAutoScroll(sheetRef, effectiveScroll, rec && rec.tab && rec.tab.id, timeline);
    const followStatus = scrollMode !== 'follow' ? null
      : !isNowPlaying ? 'only works for the playing song'
        : synced === undefined ? 'loading lyrics…'
          : timeline && timeline.source === 'lyrics' ? `synced to lyrics · ${timeline.matched} lines`
            : 'estimated (no synced lyrics)';

    const applyRecord = useCallback((r) => {
      setRec(r);
      setPrefs({ ...DEFAULT_PREFS, ...(r && r.prefs) });
    }, []);

    const lookup = useCallback(async () => {
      if (!track) return;
      setLoading(true);
      setErr(null);
      try {
        applyRecord(await api('/lookup', { method: 'POST', body: track }));
      } catch (e) {
        setErr(e.message);
      }
      setLoading(false);
    }, [track && track.uri]);

    useEffect(() => {
      setRec(null);
      setShowVersions(false);
      if (track && online) lookup();
    }, [track && track.uri, online]);

    useBus('track', (d) => {
      if (track && d.uri === track.uri) {
        api(`/tracks/${enc(track.uri)}`).then((r) => {
          applyRecord(r);
          if (d.picked) {
            setShowVersions(false);
            toast('Saved the version you picked');
          }
        }, () => {});
      }
    });

    const tab = rec && rec.status === 'ok' ? rec.tab : null;
    const effective = { ...prefs, capo: prefs.capo ?? ((tab && tab.capo) || 0) };
    const view = tab ? computeView(tab, effective) : null;

    const updatePrefs = (patch) => {
      const uri = track.uri;
      const tabCapo = (tab && tab.capo) || 0;
      setPrefs((prev) => {
        const next = { ...prev, capo: prev.capo ?? tabCapo, ...patch };
        clearTimeout(saveTimer.current);
        saveTimer.current = setTimeout(() => {
          api(`/tracks/${enc(uri)}/prefs`, { method: 'POST', body: next }).catch(() => {});
        }, 500);
        return next;
      });
    };

    const pickInBrowser = async (url) => {
      try {
        await api(`/tracks/${enc(track.uri)}/pick`, { method: 'POST', body: { ...track, url } });
        toast('Opened Ultimate Guitar — click “Use this version” on the one you want');
      } catch (e) {
        toast(e.message, true);
      }
    };

    const refetch = async (research) => {
      setLoading(true);
      try {
        applyRecord(await api(`/tracks/${enc(track.uri)}/refetch`, { method: 'POST', body: { research } }));
      } catch (e) {
        toast(e.message, true);
      }
      setLoading(false);
    };

    if (online === false) return h(Offline);
    if (!track) return h('div', { className: 'sc-empty' }, h('h2', null, 'Nothing playing'), h('p', { className: 'sc-muted' }, 'Play a song and its chords show up here.'));

    return h('div', { className: 'sc-viewer' },
      h('div', { className: 'sc-head' },
        h('div', { className: 'sc-head-text' },
          !isNowPlaying && h('button', { className: 'sc-link', onClick: onBackToNow }, '← Back to now playing'),
          h('h1', { className: 'sc-title' }, track.title),
          h('div', { className: 'sc-artist' }, track.artists.join(', ')),
          tab && h('div', { className: 'sc-muted sc-meta' },
            `UG: ${tab.song} — ${tab.artist} · version ${tab.version} · ${stars(tab.rating, tab.votes)}`,
            rec.source === 'manual' && h('span', { className: 'sc-badge' }, 'your pick'),
            tab.tuning && tab.tuning !== 'E A D G B E' && h('span', { className: 'sc-badge sc-badge-warn' }, `Tuning: ${tab.tuning}`))),
        h('div', { className: 'sc-row sc-actions' },
          h(Btn, { onClick: () => setShowVersions((v) => !v) }, showVersions ? 'Hide versions' : 'Other versions'),
          h(Btn, { onClick: () => pickInBrowser() }, 'Choose in browser'),
          h(Btn, { onClick: () => refetch(false), disabled: loading, title: 'Download the current version again' }, 'Re-fetch'))),

      showVersions && rec && h(Versions, {
        track, currentId: tab && tab.id,
        onChosen: (r) => { applyRecord(r); setShowVersions(false); },
        onPickInBrowser: pickInBrowser,
      }),

      tab && h('div', { className: 'sc-toolbar' },
        h(Stepper, { label: 'Transpose', value: effective.transpose, min: -11, max: 11,
          display: effective.transpose > 0 ? `+${effective.transpose}` : String(effective.transpose),
          onChange: (v) => updatePrefs({ transpose: v }) }),
        h(Stepper, { label: 'Capo', value: effective.capo, min: 0, max: 12,
          display: effective.capo ? String(effective.capo) : 'none',
          onChange: (v) => updatePrefs({ capo: v }) }),
        view.soundingKey && h('div', { className: 'sc-key' },
          h('span', { className: 'sc-label' }, 'Key'),
          h('span', null, view.soundingKey),
          effective.capo > 0 && h('span', { className: 'sc-muted' }, ` (${view.shapeKey} shapes)`)),
        h('label', { className: 'sc-check' },
          h('input', { type: 'checkbox', checked: effective.simplify, onChange: (e) => updatePrefs({ simplify: e.target.checked }) }),
          'Simplify'),
        h(Stepper, { label: 'Size', value: effective.fontSize, min: 10, max: 32, display: String(effective.fontSize),
          onChange: (v) => updatePrefs({ fontSize: v }) }),
        h('label', { className: 'sc-select' },
          h('span', { className: 'sc-label' }, 'Scroll'),
          h('select', { value: scrollMode, onChange: (e) => setScrollMode(e.target.value) },
            h('option', { value: 'off' }, 'Off'),
            h('option', { value: 'follow' }, 'Follow song'),
            h('option', { value: 'slow' }, 'Slow'),
            h('option', { value: 'medium' }, 'Medium'),
            h('option', { value: 'fast' }, 'Fast')),
          followStatus && h('span', { className: 'sc-muted sc-follow-status' }, followStatus)),
        (effective.transpose !== 0 || effective.capo !== ((tab.capo) || 0) || effective.simplify) &&
          h(Btn, { small: true, onClick: () => updatePrefs({ transpose: 0, capo: tab.capo || 0, simplify: false }) }, 'Reset')),

      loading && !tab && h('div', { className: 'sc-muted sc-pad' }, 'Finding chords on Ultimate Guitar…'),
      err && h('div', { className: 'sc-error' }, err, ' ', h(Btn, { small: true, onClick: lookup }, 'Retry')),
      rec && rec.status === 'nomatch' && h('div', { className: 'sc-card' },
        h('strong', null, 'No matching chord sheet found automatically.'),
        h('p', { className: 'sc-muted' }, 'Pick one from the search results or browse Ultimate Guitar yourself.'),
        h('div', { className: 'sc-row' },
          h(Btn, { primary: true, onClick: () => pickInBrowser() }, 'Choose in browser'),
          h(Btn, { onClick: () => setShowVersions(true) }, 'Show search results'))),
      rec && rec.status !== 'ok' && rec.error && h('div', { className: 'sc-error' }, rec.error,
        ' ', h(Btn, { small: true, onClick: () => refetch(true) }, 'Try again')),
      rec && rec.status === 'pending' && !rec.error && !loading && h('div', { className: 'sc-muted sc-pad' }, 'Queued…'),

      tab && h('div', { ref: sheetRef }, h(Sheet, { tab, prefs: effective, view })));
  }

  function Offline() {
    return h('div', { className: 'sc-card' },
      h('h2', null, 'Chords companion isn’t running'),
      h('p', { className: 'sc-muted' }, 'Start it in a terminal from the companion folder, then this page connects automatically:'),
      h('pre', { className: 'sc-code' }, 'npm start'));
  }

  // ---- Library -------------------------------------------------------------

  const STATUS_LABEL = { ok: 'Ready', pending: 'Queued', nomatch: 'Not found', error: 'Error' };

  function QueueBar() {
    const [q, setQ] = useState(null);
    useEffect(() => { api('/queue').then(setQ, () => {}); }, []);
    useBus('queue', setQ);
    if (!q) return null;
    const paused = q.pausedUntil && q.pausedUntil > Date.now();
    return h('div', { className: 'sc-queue' },
      h('span', null, `${q.ok} ready · ${q.pending} queued · ${q.nomatch} not found${q.error ? ` · ${q.error} errors` : ''}`),
      q.current && !paused && h('span', { className: 'sc-muted' }, ` · fetching “${q.current.title}”`),
      paused && h('span', { className: 'sc-warn' }, ` · paused until ${new Date(q.pausedUntil).toLocaleTimeString()} — ${q.pauseReason}`),
      paused && h(Btn, { small: true, onClick: () => api('/queue/resume', { method: 'POST' }).then(setQ) }, 'Resume now'));
  }

  function PlaylistTracks({ uri, onOpenTrack }) {
    const [tracks, setTracks] = useState(null);
    const load = useCallback(() => api(`/playlists/${enc(uri)}/tracks`).then((r) => setTracks(r.tracks), () => {}), [uri]);
    useEffect(() => { load(); }, [load]);
    const timer = useRef(null);
    useBus('track', () => {
      clearTimeout(timer.current);
      timer.current = setTimeout(load, 800);
    });
    if (!tracks) return h('div', { className: 'sc-muted sc-pad' }, 'Loading…');
    return h('div', { className: 'sc-tracklist' }, tracks.map((t) =>
      h('div', { key: t.uri, className: 'sc-track' },
        h('button', { className: 'sc-track-name', onClick: () => onOpenTrack(t) },
          h('span', null, t.title), h('span', { className: 'sc-muted' }, ` — ${t.artists.join(', ')}`)),
        h('span', { className: `sc-badge sc-status-${t.status}`, title: t.error || '' },
          STATUS_LABEL[t.status] || t.status, t.source === 'manual' ? ' · your pick' : ''),
        t.status !== 'ok' && h(Btn, { small: true, onClick: () =>
          api(`/tracks/${enc(t.uri)}/pick`, { method: 'POST', body: t })
            .then(() => toast('Opened Ultimate Guitar in the browser'), (e) => toast(e.message, true)) }, 'Choose…'))));
  }

  function Library({ online, onOpenTrack }) {
    const [spotifyLists, setSpotifyLists] = useState(null);
    const [selected, setSelected] = useState([]);
    const [busy, setBusy] = useState({});
    const [expanded, setExpanded] = useState(null);
    const [filter, setFilter] = useState('');

    const loadSelected = useCallback(() => api('/playlists').then((r) => setSelected(r.playlists), () => {}), []);
    useEffect(() => {
      listSpotifyPlaylists().then(setSpotifyLists, (e) => { setSpotifyLists([]); toast('Could not read your playlists: ' + e.message, true); });
    }, []);
    useEffect(() => { if (online) loadSelected(); }, [online]);
    const timer = useRef(null);
    useBus('queue', () => {
      clearTimeout(timer.current);
      timer.current = setTimeout(loadSelected, 1000);
    });

    if (online === false) return h(Offline);
    const selMap = Object.fromEntries(selected.map((p) => [p.uri, p]));

    const toggle = async (pl) => {
      setBusy((b) => ({ ...b, [pl.uri]: true }));
      try {
        if (selMap[pl.uri]) {
          await api(`/playlists/${enc(pl.uri)}`, { method: 'DELETE' });
          if (expanded === pl.uri) setExpanded(null);
        } else {
          const n = await syncPlaylist(pl);
          toast(`Prefetching chords for ${n} songs from “${pl.name}”`);
        }
        await loadSelected();
      } catch (e) {
        toast(e.message, true);
      }
      setBusy((b) => ({ ...b, [pl.uri]: false }));
    };

    const resync = async (pl) => {
      setBusy((b) => ({ ...b, [pl.uri]: true }));
      try {
        await syncPlaylist(pl);
        await loadSelected();
      } catch (e) {
        toast(e.message, true);
      }
      setBusy((b) => ({ ...b, [pl.uri]: false }));
    };

    const rows = (spotifyLists || []).filter((p) => !filter || p.name.toLowerCase().includes(filter.toLowerCase()));
    // Keep chosen playlists first.
    rows.sort((a, b) => !!selMap[b.uri] - !!selMap[a.uri]);

    return h('div', { className: 'sc-library' },
      h('h1', { className: 'sc-title' }, 'Prefetch playlists'),
      h('p', { className: 'sc-muted' },
        'Chords for songs in the playlists you tick are fetched slowly in the background and kept offline. ',
        'New songs are picked up each time you open this app.'),
      h(QueueBar),
      h('input', { className: 'sc-filter', placeholder: 'Filter playlists', value: filter, onChange: (e) => setFilter(e.target.value) }),
      !spotifyLists && h('div', { className: 'sc-muted sc-pad' }, 'Reading your playlists…'),
      h('div', { className: 'sc-playlists' }, rows.map((pl) => {
        const s = selMap[pl.uri];
        return h('div', { key: pl.uri, className: `sc-playlist${s ? ' is-selected' : ''}` },
          h('div', { className: 'sc-playlist-row' },
            h('label', { className: 'sc-check' },
              h('input', { type: 'checkbox', checked: !!s, disabled: !!busy[pl.uri], onChange: () => toggle(pl) }),
              h('span', null, pl.name), pl.folder && h('span', { className: 'sc-muted' }, ` · ${pl.folder}`)),
            s && h('div', { className: 'sc-row' },
              h('div', { className: 'sc-progress', title: `${s.ok} of ${s.total} ready` },
                h('div', { style: { width: `${s.total ? (100 * s.ok) / s.total : 0}%` } })),
              h('span', { className: 'sc-muted' }, `${s.ok}/${s.total}${s.nomatch ? ` · ${s.nomatch} not found` : ''}`),
              h(Btn, { small: true, disabled: !!busy[pl.uri], onClick: () => resync(pl) }, busy[pl.uri] ? 'Syncing…' : 'Sync'),
              h(Btn, { small: true, onClick: () => setExpanded(expanded === pl.uri ? null : pl.uri) }, expanded === pl.uri ? 'Hide songs' : 'Songs'))),
          expanded === pl.uri && h(PlaylistTracks, { uri: pl.uri, onOpenTrack }));
      })));
  }

  // ---- App shell -------------------------------------------------------------

  function App() {
    const online = useCompanionEvents();
    const nowPlaying = useNowPlaying();
    const [page, setPage] = useState('now');
    const [pinned, setPinned] = useState(null); // a library track being viewed instead of now playing

    useEffect(() => { if (online) syncSelectedOnce(); }, [online]);

    const viewing = pinned || nowPlaying;
    return h('div', { className: 'sc-root' },
      h('style', null, CSS),
      h('div', { className: 'sc-tabs' },
        h('button', { className: page === 'now' ? 'is-active' : '', onClick: () => setPage('now') }, pinned ? 'Viewer' : 'Now playing'),
        h('button', { className: page === 'library' ? 'is-active' : '', onClick: () => setPage('library') }, 'Playlists'),
        online === false && h('span', { className: 'sc-badge sc-badge-warn' }, 'companion offline')),
      page === 'now'
        ? h(Viewer, {
          track: viewing, online,
          isNowPlaying: !pinned || (nowPlaying && pinned.uri === nowPlaying.uri),
          onBackToNow: () => setPinned(null),
        })
        : h(Library, { online, onOpenTrack: (t) => { setPinned(t); setPage('now'); } }));
  }

  const CSS = `
  .sc-root { padding: 24px 32px 120px; color: var(--spice-text); max-width: 1100px; }
  .sc-tabs { display: flex; gap: 8px; align-items: center; margin-bottom: 20px; }
  .sc-tabs > button { background: var(--spice-card); color: var(--spice-text); border: 0; border-radius: 999px; padding: 6px 16px; font-weight: 600; cursor: pointer; }
  .sc-tabs > button.is-active { background: var(--spice-text); color: var(--spice-main); }
  .sc-title { font-size: 2rem; font-weight: 800; margin: 4px 0; line-height: 1.15; }
  .sc-artist { font-size: 1.05rem; color: var(--spice-subtext); }
  .sc-muted { color: var(--spice-subtext); }
  .sc-warn { color: #f5b041; }
  .sc-pad { padding: 16px 0; }
  .sc-meta { margin-top: 6px; font-size: .85rem; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .sc-head { display: flex; justify-content: space-between; gap: 16px; flex-wrap: wrap; align-items: flex-end; margin-bottom: 16px; }
  .sc-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .sc-btn { background: transparent; color: var(--spice-text); border: 1px solid var(--spice-subtext); border-radius: 999px; padding: 6px 14px; font-weight: 600; cursor: pointer; font-size: .85rem; }
  .sc-btn:hover:not(:disabled) { border-color: var(--spice-text); transform: scale(1.03); }
  .sc-btn:disabled { opacity: .5; cursor: default; }
  .sc-btn-primary { background: var(--spice-button, #1ed760); border-color: transparent; color: #000; }
  .sc-btn-small { padding: 3px 10px; font-size: .78rem; }
  .sc-link { background: none; border: 0; color: var(--spice-subtext); cursor: pointer; padding: 0; font-size: .85rem; }
  .sc-link:hover { color: var(--spice-text); text-decoration: underline; }
  .sc-toolbar { position: sticky; top: 64px; z-index: 2; display: flex; gap: 18px; flex-wrap: wrap; align-items: center; padding: 10px 14px; margin: 0 -14px 16px; background: var(--spice-main); border-bottom: 1px solid var(--spice-card); }
  .sc-stepper, .sc-key, .sc-select { display: flex; align-items: center; gap: 6px; }
  .sc-label { font-size: .72rem; text-transform: uppercase; letter-spacing: .06em; color: var(--spice-subtext); margin-right: 2px; }
  .sc-step { width: 26px; height: 26px; border-radius: 50%; border: 0; background: var(--spice-card); color: var(--spice-text); cursor: pointer; font-size: 1rem; line-height: 1; }
  .sc-step:disabled { opacity: .4; }
  .sc-value { min-width: 34px; text-align: center; font-variant-numeric: tabular-nums; font-weight: 700; }
  .sc-check { display: flex; align-items: center; gap: 6px; cursor: pointer; }
  .sc-follow-status { font-size: .75rem; margin-left: 4px; }
  .sc-select select { background: var(--spice-card); color: var(--spice-text); border: 0; border-radius: 6px; padding: 4px 6px; }
  .sc-sheet { font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; line-height: 1.45; white-space: pre; overflow-x: auto; }
  .sc-line { min-height: 1.45em; }
  .sc-chordline { color: var(--spice-subtext); }
  .sc-chord { color: var(--spice-button, #1ed760); font-weight: 700; }
  .sc-section { font-family: inherit; font-weight: 800; margin: 1.1em 0 .2em; color: var(--spice-text); }
  .sc-card, .sc-panel { background: var(--spice-card); border-radius: 10px; padding: 16px 18px; margin: 12px 0; }
  .sc-panel-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; }
  .sc-versions { display: flex; flex-direction: column; gap: 4px; max-height: 340px; overflow-y: auto; }
  .sc-version { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 8px 10px; border-radius: 6px; }
  .sc-version:hover { background: rgba(255,255,255,.05); }
  .sc-version.is-current { outline: 1px solid var(--spice-button, #1ed760); }
  .sc-version-main { font-size: .9rem; }
  .sc-badge { display: inline-block; font-size: .7rem; font-weight: 700; padding: 2px 8px; border-radius: 999px; background: rgba(255,255,255,.1); margin-left: 6px; white-space: nowrap; }
  .sc-badge-ok, .sc-status-ok { background: rgba(30,215,96,.2); color: #1ed760; }
  .sc-badge-warn, .sc-status-error { background: rgba(245,176,65,.2); color: #f5b041; }
  .sc-status-nomatch { background: rgba(241,94,108,.18); color: #f15e6c; }
  .sc-error { background: rgba(241,94,108,.15); color: #f15e6c; border-radius: 8px; padding: 10px 14px; margin: 12px 0; }
  .sc-code { background: var(--spice-main); padding: 8px 12px; border-radius: 6px; display: inline-block; }
  .sc-empty { padding: 60px 0; }
  .sc-queue { background: var(--spice-card); border-radius: 8px; padding: 10px 14px; margin: 12px 0; display: flex; gap: 6px; align-items: center; flex-wrap: wrap; font-size: .9rem; }
  .sc-filter { width: 100%; max-width: 360px; margin: 8px 0 12px; padding: 8px 12px; border-radius: 6px; border: 0; background: var(--spice-card); color: var(--spice-text); }
  .sc-playlists { display: flex; flex-direction: column; gap: 2px; }
  .sc-playlist { border-radius: 8px; padding: 6px 10px; }
  .sc-playlist.is-selected { background: var(--spice-card); }
  .sc-playlist-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; min-height: 32px; }
  .sc-progress { width: 90px; height: 6px; border-radius: 3px; background: rgba(255,255,255,.12); overflow: hidden; }
  .sc-progress > div { height: 100%; background: var(--spice-button, #1ed760); }
  .sc-tracklist { margin: 8px 0 4px 26px; display: flex; flex-direction: column; max-height: 420px; overflow-y: auto; }
  .sc-track { display: flex; align-items: center; gap: 8px; padding: 4px 0; border-top: 1px solid rgba(255,255,255,.05); }
  .sc-track-name { flex: 1; text-align: left; background: none; border: 0; color: var(--spice-text); cursor: pointer; padding: 0; font-size: .88rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sc-track-name:hover > span:first-child { text-decoration: underline; }
  `;

  return { App, chords };
})();

function render() {
  return Spicetify.React.createElement(SpotifyChords.App);
}
