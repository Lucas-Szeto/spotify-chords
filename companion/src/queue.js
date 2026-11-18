import { EventEmitter } from 'node:events';
import { BlockedError, fetchTab, findCandidates } from './ug.js';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOMATCH_RETRY = 30 * DAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Resolves tracks to UG chord sheets. A single background worker walks the
 * playlist backlog slowly; user lookups (now playing) run immediately with priority.
 */
export class Resolver extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.inflight = new Map();
    this.pausedUntil = 0;
    this.pauseReason = null;
    this.pauseMs = 0;
    this.current = null;
  }

  /** Resolve now (deduped with any in-progress resolution of the same track). */
  resolve(uri, { priority = true } = {}) {
    if (!this.inflight.has(uri)) {
      const p = this.#resolve(uri, priority).finally(() => this.inflight.delete(uri));
      this.inflight.set(uri, p);
    }
    return this.inflight.get(uri);
  }

  async #resolve(uri, priority) {
    const track = this.store.getTrack(uri);
    if (!track) throw new Error('Unknown track');
    const opts = { priority };
    try {
      if (track.source === 'manual' && track.tab?.url) {
        const tab = await fetchTab(track.tab.url, opts);
        this.store.updateTrack(uri, { status: 'ok', tab, error: null, attempts: 0, next_attempt: 0 });
      } else {
        const candidates = await findCandidates(track, opts);
        this.store.updateTrack(uri, { candidates });
        const best = candidates.find((c) => c.match);
        if (!best) {
          this.store.updateTrack(uri, {
            status: 'nomatch', source: null, tab: null, error: null, attempts: 0,
            next_attempt: Date.now() + NOMATCH_RETRY,
          });
        } else {
          const tab = await fetchTab(best.url, opts);
          this.store.updateTrack(uri, { status: 'ok', source: 'auto', tab, error: null, attempts: 0, next_attempt: 0 });
        }
      }
    } catch (e) {
      if (e instanceof BlockedError) {
        this.#pause(e.message);
        this.store.updateTrack(uri, { error: e.message }); // status unchanged; retried after the pause
      } else {
        const attempts = track.attempts + 1;
        this.store.updateTrack(uri, {
          status: track.status === 'ok' ? 'ok' : 'error', // a failed refresh keeps the cached sheet
          error: e.message,
          attempts,
          next_attempt: Date.now() + 10 * MIN * 2 ** Math.min(attempts, 8),
        });
      }
    }
    const rec = this.store.getTrack(uri);
    this.emit('track', { uri, status: rec.status });
    this.emitQueue();
    return rec;
  }

  /** Save a version the user chose (from the versions list or the browser picker). */
  saveManual(uri, tab) {
    const rec = this.store.updateTrack(uri, {
      status: 'ok', source: 'manual', tab, error: null, attempts: 0, next_attempt: 0,
    });
    this.emit('track', { uri, status: rec.status, picked: true });
    this.emitQueue();
    return rec;
  }

  /** Re-queue a track (e.g. user asked for a fresh search). */
  requeue(uri, { clearManual = false } = {}) {
    const fields = { status: 'pending', attempts: 0, next_attempt: 0, error: null };
    if (clearManual) Object.assign(fields, { source: null });
    this.store.updateTrack(uri, fields);
  }

  #pause(reason) {
    this.pauseMs = Math.min(this.pauseMs ? this.pauseMs * 2 : 15 * MIN, 6 * 60 * MIN);
    this.pausedUntil = Date.now() + this.pauseMs;
    this.pauseReason = reason;
    console.warn(`[queue] paused for ${Math.round(this.pauseMs / MIN)} min: ${reason}`);
    this.emitQueue();
  }

  resume() {
    this.pausedUntil = 0;
    this.pauseReason = null;
    this.pauseMs = 0;
    this.emitQueue();
  }

  stats() {
    return {
      ...this.store.queueStats(),
      current: this.current,
      pausedUntil: this.pausedUntil > Date.now() ? this.pausedUntil : null,
      pauseReason: this.pausedUntil > Date.now() ? this.pauseReason : null,
    };
  }

  emitQueue() {
    this.emit('queue', this.stats());
  }

  async runWorker() {
    for (;;) {
      if (Date.now() < this.pausedUntil) {
        await sleep(5000);
        continue;
      }
      const uri = this.store.nextQueued(Date.now());
      if (!uri) {
        await sleep(4000);
        continue;
      }
      const t = this.store.getTrack(uri);
      this.current = { uri, title: t.title, artists: t.artists };
      this.emitQueue();
      try {
        const rec = await this.resolve(uri, { priority: false });
        if (rec.status === 'ok') this.pauseMs = 0; // healthy again: reset backoff
      } catch (e) {
        console.error('[queue]', e);
        await sleep(5000);
      }
      this.current = null;
    }
  }
}
