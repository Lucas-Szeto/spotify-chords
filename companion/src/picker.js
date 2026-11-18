// Drives a real Microsoft Edge window (via playwright-core, no browser download needed)
// so you can browse Ultimate Guitar yourself and click "Use this version".
// The same browser profile is reused headlessly as a fallback when Cloudflare blocks plain requests.

import { parseTab } from './ug.js';

let chromiumPromise = null;
const loadChromium = () => (chromiumPromise ??= import('playwright-core').then((m) => m.chromium));

const HEADLESS_IDLE_MS = 2 * 60_000;

// Runs inside every UG page in the picker window. Must be self-contained.
function pickerOverlay() {
  if (!/(^|\.)ultimate-guitar\.com$/.test(location.hostname) || window.top !== window) return;
  const install = () => {
    if (document.getElementById('__sc_pick')) return;
    const box = document.createElement('div');
    box.id = '__sc_pick';
    box.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:2147483647;display:flex;flex-direction:column;gap:6px;'
      + 'padding:12px 14px;border-radius:12px;background:#121212;color:#fff;font:14px/1.3 system-ui,sans-serif;'
      + 'box-shadow:0 8px 28px rgba(0,0,0,.45);max-width:340px';
    const label = document.createElement('div');
    label.style.cssText = 'opacity:.75;font-size:12px';
    const btn = document.createElement('button');
    btn.style.cssText = 'all:unset;cursor:pointer;padding:9px 14px;border-radius:999px;background:#1ed760;color:#000;'
      + 'font-weight:700;text-align:center';
    box.append(label, btn);
    document.body.appendChild(box);

    let saved = false;
    const update = async () => {
      const info = await window.__chordsInfo?.().catch(() => null);
      if (!info) {
        box.style.display = 'none';
        return;
      }
      box.style.display = 'flex';
      label.textContent = `Choosing chords for “${info.title}” – ${info.artist}`;
      if (saved || btn.dataset.busy) return;
      const onTab = /^\/tab\//.test(location.pathname);
      btn.textContent = onTab ? 'Use this version' : 'Open a chords version to use it';
      btn.style.opacity = onTab ? '1' : '.5';
      btn.style.pointerEvents = onTab ? 'auto' : 'none';
    };
    btn.addEventListener('click', async () => {
      btn.dataset.busy = '1';
      btn.textContent = 'Saving…';
      const r = await window.__chordsPick(location.href).catch((e) => ({ ok: false, error: String(e) }));
      delete btn.dataset.busy;
      if (r.ok) {
        saved = true;
        btn.textContent = 'Saved ✓ — you can close this window';
        btn.style.background = '#fff';
      } else {
        btn.textContent = `Couldn't save: ${r.error}`;
        btn.style.background = '#f15e6c';
      }
    });
    update();
    setInterval(update, 1000); // UG navigates client-side; keep the button in sync
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install);
  else install();
}

export class Picker {
  constructor({ profileDir, onPick }) {
    this.profileDir = profileDir;
    this.onPick = onPick; // (uri, tab) => void
    this.ctx = null;
    this.isHeadless = false;
    this.launching = null;
    this.session = null; // { uri, title, artist }
    this.idleTimer = null;
  }

  async #context(wantHeaded) {
    if (this.launching) await this.launching.catch(() => {});
    if (this.ctx && (!wantHeaded || !this.isHeadless)) return this.ctx;
    if (this.ctx) await this.ctx.close().catch(() => {});
    this.launching = this.#launch(!wantHeaded);
    try {
      return await this.launching;
    } finally {
      this.launching = null;
    }
  }

  async #launch(headless) {
    const chromium = await loadChromium();
    const ctx = await chromium.launchPersistentContext(this.profileDir, {
      channel: 'msedge',
      headless,
      viewport: null,
      ignoreDefaultArgs: ['--enable-automation'],
      args: ['--disable-blink-features=AutomationControlled', '--no-first-run'],
    });
    await ctx.exposeBinding('__chordsInfo', () =>
      this.session ? { title: this.session.title, artist: this.session.artist } : null);
    await ctx.exposeBinding('__chordsPick', async (source, url) => {
      const s = this.session;
      if (!s) return { ok: false, error: 'No song selected – start from the Chords app in Spotify.' };
      try {
        // Re-download the page from inside the browser so its cookies/Cloudflare clearance apply,
        // and so we get fresh data even after UG's client-side navigation.
        const html = await source.page.evaluate(() => fetch(location.href, { credentials: 'include' }).then((r) => r.text()));
        const tab = parseTab(html, url);
        await this.onPick(s.uri, tab);
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    });
    await ctx.addInitScript(pickerOverlay);
    ctx.on('close', () => {
      if (this.ctx === ctx) this.ctx = null;
    });
    this.ctx = ctx;
    this.isHeadless = headless;
    return ctx;
  }

  /** Open a visible browser at `url` for choosing a version for `track`. */
  async open(track, url) {
    this.session = { uri: track.uri, title: track.title, artist: (track.artists || [])[0] || '' };
    clearTimeout(this.idleTimer);
    const ctx = await this.#context(true);
    const blank = ctx.pages().find((p) => p.url() === 'about:blank');
    const page = blank ?? (await ctx.newPage());
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
    await page.bringToFront().catch(() => {});
  }

  /** Fetch a UG page through the real browser (Cloudflare fallback). */
  async fetchHtml(url) {
    const ctx = await this.#context(false);
    const page = await ctx.newPage();
    try {
      // Use the raw HTML response: UG's scripts remove the js-store element after hydrating.
      // If Cloudflare shows a challenge first, it reloads the page once solved — follow that.
      let resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      for (let i = 0; i < 3 && resp; i++) {
        const html = await resp.text().catch(() => '');
        if (html.includes('js-store')) return html;
        resp = await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => null);
      }
      const html = await page.evaluate(() => fetch(location.href, { credentials: 'include' }).then((r) => r.text()));
      if (html.includes('js-store')) return html;
      throw new Error('Ultimate Guitar did not return page data in the browser either.');
    } finally {
      await page.close().catch(() => {});
      if (this.isHeadless) {
        clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => {
          if (this.isHeadless && this.ctx) this.ctx.close().catch(() => {});
        }, HEADLESS_IDLE_MS);
      }
    }
  }

  async close() {
    clearTimeout(this.idleTimer);
    if (this.ctx) await this.ctx.close().catch(() => {});
  }
}
