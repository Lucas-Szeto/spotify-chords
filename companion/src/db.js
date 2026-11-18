import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS tracks (
  uri          TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  artists      TEXT NOT NULL,           -- JSON array of names
  album        TEXT,
  status       TEXT NOT NULL DEFAULT 'pending',  -- pending | ok | nomatch | error
  source       TEXT,                    -- auto | manual
  tab          TEXT,                    -- JSON: chosen UG tab incl. content
  candidates   TEXT,                    -- JSON: UG search results (chords only)
  prefs        TEXT,                    -- JSON: transpose/capo/simplify/fontSize
  error        TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0,
  next_attempt INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS tracks_queue ON tracks(status, next_attempt);
CREATE TABLE IF NOT EXISTS playlists (
  uri       TEXT PRIMARY KEY,
  name      TEXT,
  synced_at INTEGER
);
CREATE TABLE IF NOT EXISTS playlist_tracks (
  playlist_uri TEXT NOT NULL,
  track_uri    TEXT NOT NULL,
  pos          INTEGER,
  PRIMARY KEY (playlist_uri, track_uri)
);
`;

const JSON_FIELDS = ['artists', 'tab', 'candidates', 'prefs'];
const UPDATABLE = new Set(['title', 'artists', 'album', 'status', 'source', 'tab', 'candidates', 'prefs', 'error', 'attempts', 'next_attempt']);

function rowToTrack(row) {
  if (!row) return null;
  const t = { ...row };
  for (const f of JSON_FIELDS) t[f] = row[f] ? JSON.parse(row[f]) : null;
  t.artists ??= [];
  return t;
}

export class Store {
  constructor(dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'chords.db'));
    this.db.exec(SCHEMA);
  }

  tx(fn) {
    this.db.exec('BEGIN');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  getTrack(uri) {
    return rowToTrack(this.db.prepare('SELECT * FROM tracks WHERE uri = ?').get(uri));
  }

  /** Insert a track if new; refresh its title/artists if known. Never touches cache status. */
  upsertTrack({ uri, title, artists, album }) {
    this.db.prepare(`
      INSERT INTO tracks (uri, title, artists, album, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(uri) DO UPDATE SET title = excluded.title, artists = excluded.artists,
        album = COALESCE(excluded.album, tracks.album)
    `).run(uri, title, JSON.stringify(artists || []), album || null, Date.now());
    return this.getTrack(uri);
  }

  updateTrack(uri, fields) {
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(fields)) {
      if (!UPDATABLE.has(k)) throw new Error(`Unknown field ${k}`);
      sets.push(`${k} = ?`);
      vals.push(JSON_FIELDS.includes(k) ? (v == null ? null : JSON.stringify(v)) : v);
    }
    sets.push('updated_at = ?');
    vals.push(Date.now(), uri);
    this.db.prepare(`UPDATE tracks SET ${sets.join(', ')} WHERE uri = ?`).run(...vals);
    return this.getTrack(uri);
  }

  /** Next track the background worker should resolve, or null. */
  nextQueued(now) {
    const row = this.db.prepare(`
      SELECT uri FROM tracks
      WHERE next_attempt <= ? AND (
        status = 'pending'
        OR (status = 'error' AND attempts < 6)
        OR (status = 'nomatch' AND uri IN (SELECT track_uri FROM playlist_tracks))
      )
      ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'error' THEN 1 ELSE 2 END, rowid
      LIMIT 1
    `).get(now);
    return row?.uri ?? null;
  }

  queueStats() {
    const rows = this.db.prepare(`
      SELECT t.status, COUNT(*) AS n FROM tracks t
      WHERE t.uri IN (SELECT track_uri FROM playlist_tracks) GROUP BY t.status
    `).all();
    const out = { ok: 0, pending: 0, nomatch: 0, error: 0 };
    for (const r of rows) out[r.status] = r.n;
    return out;
  }

  // ---- playlists -------------------------------------------------------

  listPlaylists() {
    return this.db.prepare(`
      SELECT p.uri, p.name, p.synced_at AS syncedAt,
        COUNT(pt.track_uri) AS total,
        COALESCE(SUM(t.status = 'ok'), 0) AS ok,
        COALESCE(SUM(t.status = 'nomatch'), 0) AS nomatch,
        COALESCE(SUM(t.status = 'pending'), 0) AS pending,
        COALESCE(SUM(t.status = 'error'), 0) AS error
      FROM playlists p
      LEFT JOIN playlist_tracks pt ON pt.playlist_uri = p.uri
      LEFT JOIN tracks t ON t.uri = pt.track_uri
      GROUP BY p.uri ORDER BY p.name COLLATE NOCASE
    `).all();
  }

  syncPlaylist(uri, name, tracks) {
    return this.tx(() => {
      this.db.prepare(`
        INSERT INTO playlists (uri, name, synced_at) VALUES (?, ?, ?)
        ON CONFLICT(uri) DO UPDATE SET name = excluded.name, synced_at = excluded.synced_at
      `).run(uri, name, Date.now());
      this.db.prepare('DELETE FROM playlist_tracks WHERE playlist_uri = ?').run(uri);
      const link = this.db.prepare('INSERT OR IGNORE INTO playlist_tracks (playlist_uri, track_uri, pos) VALUES (?, ?, ?)');
      tracks.forEach((t, i) => {
        this.upsertTrack(t);
        link.run(uri, t.uri, i);
      });
    });
  }

  removePlaylist(uri) {
    this.tx(() => {
      this.db.prepare('DELETE FROM playlist_tracks WHERE playlist_uri = ?').run(uri);
      this.db.prepare('DELETE FROM playlists WHERE uri = ?').run(uri);
    });
  }

  playlistTracks(uri) {
    return this.db.prepare(`
      SELECT t.uri, t.title, t.artists, t.status, t.source, t.error,
        json_extract(t.tab, '$.version') AS version,
        json_extract(t.tab, '$.rating') AS rating
      FROM playlist_tracks pt JOIN tracks t ON t.uri = pt.track_uri
      WHERE pt.playlist_uri = ? ORDER BY pt.pos
    `).all(uri).map((r) => ({ ...r, artists: JSON.parse(r.artists) }));
  }
}
