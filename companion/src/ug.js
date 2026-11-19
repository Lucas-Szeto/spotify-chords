import { fromUgApplicature } from './chords.js';

// Ultimate Guitar access: polite throttled fetching, page parsing, and match ranking.
// UG has no public API; pages embed their data as JSON in <div class="js-store" data-content="...">.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const HEADERS = { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' };

const PRIORITY_GAP_MS = 1500;            // user-driven lookups
const BACKGROUND_GAP_MS = [6000, 10000]; // prefetch: random gap in this range

export class BlockedError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- throttle ------------------------------------------------------------
// One global clock for every request to UG. Priority requests jump ahead of background ones.
let lastRequest = 0;
let priorityWaiting = 0;

async function throttle(priority) {
  if (priority) {
    priorityWaiting++;
    try {
      while (Date.now() < lastRequest + PRIORITY_GAP_MS) await sleep(lastRequest + PRIORITY_GAP_MS - Date.now());
    } finally {
      priorityWaiting--;
    }
  } else {
    const gap = BACKGROUND_GAP_MS[0] + Math.random() * (BACKGROUND_GAP_MS[1] - BACKGROUND_GAP_MS[0]);
    for (;;) {
      const wait = lastRequest + gap - Date.now();
      if (wait <= 0 && priorityWaiting === 0) break;
      await sleep(Math.max(wait, 250));
    }
  }
  lastRequest = Date.now();
}

let browserFallback = null;
/** fn(url) => Promise<html>; used when plain requests get blocked by Cloudflare. */
export function setBrowserFallback(fn) {
  browserFallback = fn;
}

async function getHtml(url, { priority = false } = {}) {
  await throttle(priority);
  let res, html;
  try {
    res = await fetch(url, { headers: HEADERS, redirect: 'follow' });
    html = await res.text();
  } catch (e) {
    throw new Error(`Network error talking to Ultimate Guitar: ${e.message}`);
  }
  // Note: a search with no results is a 404 that still carries page data, so any page with
  // js-store is usable. Every UG page embeds Cloudflare's challenge-platform script, so only
  // an actual interstitial ("Just a moment...") or a 403/429/503 counts as being blocked.
  if (html.includes('js-store')) return html;

  const blocked = [403, 429, 503].includes(res.status) || /<title>\s*Just a moment/i.test(html);
  if (blocked && browserFallback) {
    try {
      const h = await browserFallback(url);
      if (h && h.includes('js-store')) return h;
    } catch (e) {
      console.warn('[ug] browser fallback failed:', e.message);
    }
  }
  if (blocked) throw new BlockedError(`Ultimate Guitar is blocking automated requests (HTTP ${res.status}).`);
  if (res.status === 404) throw new Error('That Ultimate Guitar page no longer exists.');
  throw new Error(`Unexpected response from Ultimate Guitar (HTTP ${res.status}).`);
}

// ---- parsing -------------------------------------------------------------

const ENTITIES = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'", nbsp: ' ' };
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function parseStore(html) {
  const tag = html.match(/<div[^>]*class="js-store"[^>]*>/);
  const attr = tag?.[0].match(/data-content="([^"]*)"/);
  if (!attr) throw new Error('Could not find page data on the Ultimate Guitar page (the site layout may have changed).');
  const data = JSON.parse(decodeEntities(attr[1]));
  return data?.store?.page?.data ?? {};
}

function toCandidate(r) {
  return {
    id: r.id,
    url: r.tab_url,
    song: r.song_name,
    artist: r.artist_name,
    type: r.type,
    version: r.version ?? 1,
    rating: r.rating ?? 0,
    votes: r.votes ?? 0,
    tonality: r.tonality_name || '',
  };
}

/** Free chord sheets only (skips Pro/Official paid versions, which have no text content). */
export async function search(query, opts) {
  const url = `https://www.ultimate-guitar.com/search.php?search_type=title&value=${encodeURIComponent(query)}`;
  const data = parseStore(await getHtml(url, opts));
  return (data.results || [])
    .filter((r) => r.type === 'Chords' && !r.marketing_type && r.tab_url && r.id)
    .map(toCandidate);
}

export function parseTab(html, fallbackUrl) {
  const d = parseStore(html);
  const t = d.tab || {};
  const v = d.tab_view || {};
  const content = v.wiki_tab?.content;
  if (!content) throw new Error('This Ultimate Guitar page has no text chord sheet (Pro/Official versions are not supported).');
  return {
    id: t.id,
    url: t.tab_url || fallbackUrl,
    song: t.song_name || '',
    artist: t.artist_name || '',
    type: t.type || '',
    version: t.version ?? 1,
    rating: t.rating ?? 0,
    votes: t.votes ?? 0,
    tonality: v.meta?.tonality || t.tonality_name || '',
    capo: Number(v.meta?.capo) || 0,
    tuning: v.meta?.tuning?.value || '',
    diagrams: fromUgApplicature(v.applicature),
    content,
    fetchedAt: Date.now(),
  };
}

export async function fetchTab(url, opts) {
  if (!isUgUrl(url)) throw new Error('Not an Ultimate Guitar tab URL.');
  return parseTab(await getHtml(url, opts), url);
}

export function isUgUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && /(^|\.)ultimate-guitar\.com$/.test(u.hostname);
  } catch {
    return false;
  }
}

// ---- matching ------------------------------------------------------------

export function norm(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]+/g, '');
}

const VERSION_WORDS = 'remaster|remastered|live|version|edit|mix|mono|stereo|acoustic|demo|recorded|session|deluxe|bonus|single|instrumental|radio|edition|anniversary|take|reprise|from';

/** Strip Spotify title decorations: "Song - Remastered 2011", "(feat. X)", "[Live]" ... */
export function cleanTitle(title) {
  let t = String(title || '');
  t = t.replace(/\s*[([](feat\.?|ft\.?|featuring|with)\s[^)\]]*[)\]]/gi, '');
  t = t.replace(new RegExp(`\\s+-\\s+.*\\b(${VERSION_WORDS})\\b.*$`, 'i'), '');
  t = t.replace(new RegExp(`\\s*[([][^)\\]]*\\b(${VERSION_WORDS})\\b[^)\\]]*[)\\]]`, 'gi'), '');
  return t.trim() || String(title || '').trim();
}

function similar(a, b) {
  return a && b && (a === b || a.includes(b) || b.includes(a));
}

/** Rank candidates: confident matches first, then by vote-weighted rating. */
export function rankCandidates(candidates, { title, artists }) {
  const nt = norm(cleanTitle(title));
  const nas = (artists || []).map(norm).filter(Boolean);
  return candidates
    .map((c) => {
      const artistMatch = nas.some((a) => similar(a, norm(c.artist)));
      const songMatch = similar(nt, norm(c.song));
      // Bayesian average: a 5.0 with 3 votes shouldn't beat a 4.8 with 3000.
      const score = (c.votes * c.rating + 20 * 3.5) / (c.votes + 20);
      return { ...c, match: artistMatch && songMatch, score: Math.round(score * 1000) / 1000 };
    })
    .sort((a, b) => b.match - a.match || b.score - a.score);
}

/** Search UG for a track, trying "title artist" first and plain title as a fallback. */
export async function findCandidates(track, opts) {
  const title = cleanTitle(track.title);
  const artist = track.artists?.[0] || '';
  let found = await search(`${title} ${artist}`.trim(), opts);
  let ranked = rankCandidates(found, track);
  if (!ranked.some((c) => c.match) && artist) {
    const more = await search(title, opts);
    const seen = new Set(found.map((c) => c.id));
    found = found.concat(more.filter((c) => !seen.has(c.id)));
    ranked = rankCandidates(found, track);
  }
  return ranked;
}
