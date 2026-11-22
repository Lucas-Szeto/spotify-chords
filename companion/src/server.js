import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './db.js';
import { Resolver } from './queue.js';
import { Picker } from './picker.js';
import { fetchTab, isUgUrl, cleanTitle, findCandidates, setBrowserFallback } from './ug.js';
import { lookupChord } from './chords.js';
import { detectTuning } from './detect.js';

const PORT = Number(process.env.CHORDS_PORT) || 7123;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.CHORDS_DATA_DIR || path.join(ROOT, 'data');
const NOMATCH_RECHECK_MS = 7 * 24 * 3600_000; // now-playing lookups re-search "not found" songs weekly

const store = new Store(DATA_DIR);
const resolver = new Resolver(store);
const picker = new Picker({
  profileDir: path.join(DATA_DIR, 'browser-profile'),
  onPick: (uri, tab) => resolver.saveManual(uri, tab),
});
setBrowserFallback((url) => picker.fetchHtml(url));

// ---- helpers -------------------------------------------------------------

// Only the Spotify client (Spicetify) may call us from a browser context.
const ALLOWED_ORIGIN = /^(https:\/\/([a-z0-9-]+\.)*spotify\.com|sp:\/\/[a-z0-9-]+)$/i;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function cors(req, res) {
  const origin = req.headers.origin;
  if (!origin) return true; // curl / scripts on this machine
  if (!ALLOWED_ORIGIN.test(origin) && origin !== process.env.CHORDS_DEV_ORIGIN) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  return true;
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 5_000_000) throw new HttpError(413, 'Body too large');
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

function trackInput(body, uri = body.uri) {
  if (typeof uri !== 'string' || !uri.startsWith('spotify:')) throw new HttpError(400, 'uri must be a spotify: URI');
  if (typeof body.title !== 'string' || !body.title.trim()) throw new HttpError(400, 'title is required');
  const artists = Array.isArray(body.artists) ? body.artists.filter((a) => typeof a === 'string') : [];
  return { uri, title: body.title.trim(), artists, album: typeof body.album === 'string' ? body.album : null };
}

function requireTrack(uri) {
  const t = store.getTrack(uri);
  if (!t) throw new HttpError(404, 'Track not cached yet');
  return t;
}

function publicTrack(t) {
  if (!t) return null;
  const { candidates, ...rest } = t;
  return { ...rest, candidateCount: candidates?.length ?? 0 };
}

function searchUrl(t) {
  const q = `${cleanTitle(t.title)} ${t.artists?.[0] || ''}`.trim();
  return `https://www.ultimate-guitar.com/search.php?search_type=title&value=${encodeURIComponent(q)}`;
}

// ---- server-sent events -----------------------------------------------------

const clients = new Set();
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}
resolver.on('track', (d) => broadcast('track', d));
resolver.on('queue', (d) => broadcast('queue', d));
setInterval(() => {
  for (const res of clients) res.write(': ping\n\n');
}, 25_000).unref();

// ---- routes ----------------------------------------------------------------

const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
  routes.push({ method, re, keys, handler });
};

route('GET', '/api/health', () => ({ ok: true, version: '0.1.0' }));

route('GET', '/api/events', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(`event: queue\ndata: ${JSON.stringify(resolver.stats())}\n\n`);
  clients.add(res);
  req.on('close', () => clients.delete(res));
  return undefined; // keep the stream open
});

// Now-playing lookup: returns the cached sheet, or resolves it immediately.
route('POST', '/api/lookup', async (req) => {
  const input = trackInput(await readJson(req));
  let t = store.upsertTrack(input);
  const now = Date.now();
  const fresh = t.status === 'ok'
    || (t.status === 'nomatch' && now - t.updated_at < NOMATCH_RECHECK_MS)
    || (t.status === 'error' && t.next_attempt > now);
  if (!fresh) t = await resolver.resolve(t.uri, { priority: true });
  return publicTrack(t);
});

route('GET', '/api/tracks/:uri', (req, res, p) => publicTrack(requireTrack(p.uri)));

route('GET', '/api/tracks/:uri/candidates', async (req, res, p, url) => {
  let t = requireTrack(p.uri);
  if (!t.candidates || url.searchParams.get('refresh') === '1') {
    const candidates = await findCandidates(t, { priority: true });
    t = store.updateTrack(t.uri, { candidates });
  }
  return { candidates: t.candidates, currentId: t.tab?.id ?? null, searchUrl: searchUrl(t) };
});

route('POST', '/api/tracks/:uri/select', async (req, res, p) => {
  requireTrack(p.uri);
  const { url } = await readJson(req);
  if (!isUgUrl(url)) throw new HttpError(400, 'url must be an Ultimate Guitar URL');
  const tab = await fetchTab(url, { priority: true });
  return publicTrack(resolver.saveManual(p.uri, tab));
});

route('POST', '/api/tracks/:uri/pick', async (req, res, p) => {
  const body = await readJson(req);
  const t = body.title ? store.upsertTrack(trackInput(body, p.uri)) : requireTrack(p.uri);
  const url = body.url && isUgUrl(body.url) ? body.url : searchUrl(t);
  await picker.open(t, url);
  return { ok: true, url };
});

route('POST', '/api/tracks/:uri/prefs', async (req, res, p) => {
  requireTrack(p.uri);
  const b = await readJson(req);
  const clamp = (v, lo, hi, d) => (Number.isFinite(+v) ? Math.min(hi, Math.max(lo, Math.round(+v))) : d);
  const prefs = b.reset ? null : {
    transpose: clamp(b.transpose, -11, 11, 0),
    capo: clamp(b.capo, 0, 12, 0),
    simplify: !!b.simplify,
    fontSize: clamp(b.fontSize, 10, 32, 15),
    tuneCents: clamp(b.tuneCents, -50, 50, 0), // how far the recording is off concert pitch
  };
  return publicTrack(store.updateTrack(p.uri, { prefs }));
});

// Re-download the current choice (or re-search if it was automatic and `research` is set).
route('POST', '/api/tracks/:uri/refetch', async (req, res, p) => {
  requireTrack(p.uri);
  const { research } = await readJson(req);
  resolver.requeue(p.uri, { clearManual: !!research });
  return publicTrack(await resolver.resolve(p.uri, { priority: true }));
});

// UG's own chord diagrams for the sheet. Sheets cached before diagrams were stored get
// them fetched once (only the diagrams are merged in; your chosen version is untouched).
const diagramFetches = new Map();
route('GET', '/api/tracks/:uri/diagrams', async (req, res, p) => {
  const t = requireTrack(p.uri);
  if (!t.tab) return { diagrams: {} };
  if (t.tab.diagrams) return { diagrams: t.tab.diagrams };
  if (!diagramFetches.has(t.uri)) {
    const job = fetchTab(t.tab.url, { priority: true })
      .then((fresh) => {
        const cur = store.getTrack(t.uri);
        if (cur?.tab?.url === t.tab.url) store.updateTrack(t.uri, { tab: { ...cur.tab, diagrams: fresh.diagrams } });
        return fresh.diagrams;
      })
      .finally(() => diagramFetches.delete(t.uri));
    diagramFetches.set(t.uri, job);
  }
  try {
    return { diagrams: await diagramFetches.get(t.uri) };
  } catch (e) {
    return { diagrams: {}, error: e.message }; // the app falls back to the chord library
  }
});

// Any chord name -> shapes from the chord library (used for transposed/simplified chords).
route('GET', '/api/chord', (req, res, p, url) => lookupChord(url.searchParams.get('name') || ''));

// Listen to what Spotify is playing and estimate the recording's tuning offset.
route('POST', '/api/tuning/detect', async (req) => {
  const { seconds } = await readJson(req);
  return detectTuning({ seconds: Number(seconds) || 10, processName: process.env.CHORDS_CAPTURE_PROCESS || 'Spotify' });
});

route('GET', '/api/playlists', () => ({ playlists: store.listPlaylists() }));

route('PUT', '/api/playlists/:uri', async (req, res, p) => {
  const body = await readJson(req);
  if (!p.uri.startsWith('spotify:')) throw new HttpError(400, 'Bad playlist uri');
  const tracks = (Array.isArray(body.tracks) ? body.tracks : [])
    .map((t) => {
      try {
        return trackInput(t);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  store.syncPlaylist(p.uri, String(body.name || 'Playlist'), tracks);
  resolver.emitQueue();
  return { ok: true, tracks: tracks.length };
});

route('DELETE', '/api/playlists/:uri', (req, res, p) => {
  store.removePlaylist(p.uri);
  resolver.emitQueue();
  return { ok: true };
});

route('GET', '/api/playlists/:uri/tracks', (req, res, p) => ({ tracks: store.playlistTracks(p.uri) }));

route('GET', '/api/queue', () => resolver.stats());
route('POST', '/api/queue/resume', () => (resolver.resume(), resolver.stats()));

// ---- server ----------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  if (!cors(req, res)) return send(res, 403, { error: 'Origin not allowed' });
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }
  const url = new URL(req.url, `http://${req.headers.host}`);
  for (const r of routes) {
    const m = r.method === req.method && url.pathname.match(r.re);
    if (!m) continue;
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    try {
      const out = await r.handler(req, res, params, url);
      if (out !== undefined) send(res, 200, out);
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) console.error(`[${req.method} ${url.pathname}]`, e);
      if (!res.headersSent) send(res, status, { error: e.message });
    }
    return;
  }
  send(res, 404, { error: 'Not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Spotify Chords companion listening on http://127.0.0.1:${PORT}`);
  console.log(`Cache: ${path.join(DATA_DIR, 'chords.db')}`);
  resolver.runWorker();
});

const shutdown = async () => {
  await picker.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
