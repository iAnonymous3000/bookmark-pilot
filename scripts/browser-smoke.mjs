#!/usr/bin/env node
/**
 * Real-browser smoke test: loads the unpacked extension (manifest.json + icons + src, exactly what
 * ships) into headless Brave/Chromium and checks what Node unit tests cannot:
 *   1. The popup and Settings pages load under the real extension CSP with no exceptions,
 *      CSP violations, or console errors.
 *   2. Web Locks are shared between an extension page and the service worker, and a lock held by a
 *      page is released when that page closes (the crash-safety premise of the Undo journal).
 *   3. chrome.storage.session written by a page is visible to the service worker.
 *   4. chrome.bookmarks index semantics match what Undo relies on: moving without an index appends,
 *      and moving back with the recorded index restores the exact position.
 *   5. The page extractor reads only rendered text: hidden, collapsed, transparent and clipped text
 *      never reaches the page summary (and so never the optional local-model prompt).
 *   6. The 500-site habit cap evicts the least recently used site in REAL browser storage, which
 *      returns keys sorted (insertion-order fakes hid this bug).
 *   7. At the 400x600 popup size, Save is visible and unobstructed, and keyboard focus never hides
 *      behind the pinned Save row while tabbing through a long checklist (WCAG 2.4.11).
 *   8. No rendered text in Settings (with setup help open) is smaller than 12 px.
 *   9. The real popup, pointed at a real page: Organize then Undo removes the new folder and page
 *      bookmark when unchanged, and keeps both when the user renamed and moved them afterwards.
 *
 * Usage: node scripts/browser-smoke.mjs   (BRAVE_BIN or CHROME_BIN to choose the browser)
 * Uses a throwaway profile; your own browser profile is never touched.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');

// Check 9: a page whose title matches three loose bookmarks on the bar (the regression-test fixture).
const UNDO_PAGE_HTML = '<!doctype html><title>DF64 Espresso Grinder Review</title><h1>Espresso Grinder</h1><p>Espresso grinder review.</p>';
const UNDO_BAR = [
  'Niche Zero Espresso Grinder Review',
  'Weather Radar',
  'Best Burr Grinders for Espresso',
  'Bank Login',
  'Espresso Grinder Buying Guide',
  'Train Timetable'
];

// Check 5 fixture: one visible heading and paragraph; everything else is hidden in a different way.
const EXTRACTOR_FIXTURE = `
<main>
  <h1>Visible Heading Alpha</h1>
  <section style="display:none"><h2>Archived Secret Heading</h2>
    <p>Archived secret paragraph that is plenty long enough to count as a snippet chunk.</p></section>
  <details><summary>More</summary><h2>Collapsed Secret Heading</h2>
    <p>Collapsed secret paragraph that is plenty long enough to count as a snippet chunk.</p></details>
  <div style="visibility:hidden"><h2>Invisible Secret Heading</h2></div>
  <div style="opacity:0"><p>Transparent secret paragraph that is plenty long enough to count here.</p></div>
  <h2 style="position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)">Clipped Secret Heading</h2>
  <p>Visible paragraph text that is clearly long enough to be part of the page snippet.</p>
</main>`;
// Branded Google Chrome 137+ ignores --load-extension, so Brave and Chromium come first.
// Chrome for Testing (used in CI) still honours it; point CHROME_BIN at it.
const BROWSER_CANDIDATES = [
  process.env.BRAVE_BIN,
  process.env.CHROME_BIN,
  // macOS
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  // Linux
  '/usr/bin/brave-browser',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  // Windows
  'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
].filter(Boolean);

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = [];
    ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.eventHandlers) fn(msg);
      }
    });
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP connection failed')), { once: true });
    });
    return new Cdp(ws);
  }
  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }
  // Runs a fixed expression written in this script inside the throwaway headless browser via the
  // DevTools protocol (Runtime.evaluate). It never evaluates external or user-supplied input.
  async evaluate(sessionId, expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluation failed');
    }
    return res.result?.value;
  }
  onEvent(fn) { this.eventHandlers.push(fn); }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

async function waitFor(fn, label, timeoutMs = 15000) {
  const started = Date.now();
  let lastErr = null;
  while (Date.now() - started < timeoutMs) {
    try {
      if (await fn()) return;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

function stageExtension(dir) {
  // Test-only: host access to 127.0.0.1 stands in for the activeTab grant a real toolbar click or
  // right-click gives, so check 9 can drive the popup against a local fixture page (read its URL
  // and title, run the extractor). The shipped manifest is unchanged; the release audit separately
  // enforces that it requests no install-time hosts.
  const manifest = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'manifest.json'), 'utf8'));
  manifest.host_permissions = ['http://127.0.0.1/*'];
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.cpSync(path.join(PROJECT_ROOT, 'icons'), path.join(dir, 'icons'), { recursive: true });
  fs.cpSync(path.join(PROJECT_ROOT, 'src'), path.join(dir, 'src'), { recursive: true });
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false });
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
}

// Layout and type checks must not run before the page's CSS has loaded (they would measure an
// unstyled page); module scripts can finish initializing first.
const STYLES_READY = "document.readyState === 'complete' && [...document.querySelectorAll('link[rel=stylesheet]')].every((l) => l.sheet)";

async function openExtensionPage(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const problems = [];
  cdp.onEvent((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Runtime.exceptionThrown') {
      problems.push(`exception: ${msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text}`);
    } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      problems.push(`log: ${msg.params.entry.text}`);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      problems.push(`console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(' ')}`);
    }
  });
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Log.enable', {}, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Page.navigate', { url }, sessionId);
  return { targetId, sessionId, problems };
}

async function main() {
  const bin = BROWSER_CANDIDATES.find((p) => fs.existsSync(p));
  if (!bin) throw new Error('No Brave/Chrome/Chromium found. Set BRAVE_BIN or CHROME_BIN.');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-browser-smoke-'));
  const extDir = path.join(workDir, 'extension');
  const profileDir = path.join(workDir, 'profile');
  fs.mkdirSync(extDir);
  fs.mkdirSync(profileDir);
  stageExtension(extDir);

  const proc = spawn(bin, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    `--disable-extensions-except=${extDir}`,
    `--load-extension=${extDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString(); });

  let cdp = null;
  try {
    await waitFor(() => /DevTools listening on (ws:\/\/\S+)/.test(stderr), 'DevTools endpoint', 20000);
    cdp = await Cdp.connect(stderr.match(/DevTools listening on (ws:\/\/\S+)/)[1]);
    console.log(`Browser smoke test with ${path.basename(bin)} (headless), unpacked from src/`);

    let sw = null;
    try {
      await waitFor(async () => {
        const { targetInfos } = await cdp.send('Target.getTargets');
        sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.endsWith('/src/background/service-worker.js'));
        return Boolean(sw);
      }, 'extension service worker');
    } catch (err) {
      throw new Error(
        `${err.message}. The browser did not load the extension. Google Chrome 137 and later ignores ` +
        '--load-extension; use Brave, Chromium or Chrome for Testing (set BRAVE_BIN or CHROME_BIN).'
      );
    }
    const extId = new URL(sw.url).hostname;
    const { sessionId: swSession } = await cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
    await cdp.send('Runtime.enable', {}, swSession);
    await waitFor(
      () => cdp.evaluate(swSession, 'typeof chrome !== "undefined" && Boolean(chrome.bookmarks && chrome.storage?.session)'),
      'service worker chrome APIs'
    );
    const base = `chrome-extension://${extId}`;

    // 1. Pages load cleanly under the real extension CSP.
    let options = null;
    await check('Settings page loads with no exceptions, CSP violations, or console errors', async () => {
      options = await openExtensionPage(cdp, `${base}/src/options/options.html`);
      await waitFor(() => cdp.evaluate(options.sessionId, '!document.getElementById("save-settings-btn").disabled'), 'Settings init');
      await new Promise((r) => setTimeout(r, 300));
      if (options.problems.length) throw new Error(options.problems.join(' | '));
    });
    await check('Popup page loads with no exceptions, CSP violations, or console errors', async () => {
      const popup = await openExtensionPage(cdp, `${base}/src/popup/popup.html`);
      // Opened as a tab, the popup targets itself (not a web page), so it ends in a handled state.
      await waitFor(() => cdp.evaluate(popup.sessionId, 'document.getElementById("engine-meta").textContent !== "Analyzing…"'), 'popup init');
      await new Promise((r) => setTimeout(r, 300));
      await cdp.send('Target.closeTarget', { targetId: popup.targetId });
      if (popup.problems.length) throw new Error(popup.problems.join(' | '));
    });

    // 2. Web Locks across contexts, released when the holder closes.
    const lockName = 'bookmark-pilot-op-browser-smoke';
    const swSeesLockHeld = () => cdp.evaluate(swSession,
      `navigator.locks.request(${JSON.stringify(lockName)}, { ifAvailable: true }, (lock) => lock === null)`);
    await check('A lock held by an extension page is visible to the service worker', async () => {
      await cdp.evaluate(options.sessionId,
        `navigator.locks.request(${JSON.stringify(lockName)}, () => new Promise(() => {})); true`);
      await waitFor(swSeesLockHeld, 'service worker to see the held lock', 5000);
    });
    await check('Closing the page releases its lock (Undo crash-safety premise)', async () => {
      await cdp.send('Target.closeTarget', { targetId: options.targetId });
      await waitFor(async () => !(await swSeesLockHeld()), 'lock release after page close', 5000);
    });

    // 3. Session storage shared between a page and the worker.
    await check('chrome.storage.session written by a page is read by the service worker', async () => {
      const page = await openExtensionPage(cdp, `${base}/src/options/options.html`);
      await waitFor(() => cdp.evaluate(page.sessionId, 'document.readyState === "complete" && typeof chrome !== "undefined"'), 'page ready');
      const token = `smoke-${Date.now()}`;
      await cdp.evaluate(page.sessionId, `chrome.storage.session.set({ bp_smoke: ${JSON.stringify(token)} }).then(() => true)`);
      const seen = await cdp.evaluate(swSession, `chrome.storage.session.get('bp_smoke').then((r) => r.bp_smoke)`);
      await cdp.evaluate(swSession, `chrome.storage.session.remove('bp_smoke').then(() => true)`);
      await cdp.send('Target.closeTarget', { targetId: page.targetId });
      if (seen !== token) throw new Error(`worker read ${JSON.stringify(seen)}`);
    });

    // 4. Bookmark index semantics Undo depends on.
    await check('Bookmark move appends without an index and restores exact position with one', async () => {
      const order = await cdp.evaluate(swSession, `(async () => {
        const src = await chrome.bookmarks.create({ parentId: '1', title: 'bp-smoke-src' });
        const dst = await chrome.bookmarks.create({ parentId: '1', title: 'bp-smoke-dst' });
        const ids = [];
        for (const t of ['A', 'B', 'C', 'D']) ids.push((await chrome.bookmarks.create({ parentId: src.id, title: t, url: 'https://smoke.test/' + t })).id);
        const titles = async (id) => (await chrome.bookmarks.getChildren(id)).map((n) => n.title).join('');
        const [b] = await chrome.bookmarks.get(ids[1]);
        const [d] = await chrome.bookmarks.get(ids[3]);
        // Organize order: highest position first, each inserted at the same destination slot.
        await chrome.bookmarks.move(d.id, { parentId: dst.id, index: 0 });
        await chrome.bookmarks.move(b.id, { parentId: dst.id, index: 0 });
        const afterMove = await titles(src.id) + '|' + await titles(dst.id);
        // Undo order: lowest original position first, back to the recorded index.
        await chrome.bookmarks.move(b.id, { parentId: src.id, index: b.index });
        await chrome.bookmarks.move(d.id, { parentId: src.id, index: d.index });
        const afterUndo = await titles(src.id);
        // Without an index, a move appends at the end.
        await chrome.bookmarks.move(ids[0], { parentId: dst.id });
        await chrome.bookmarks.move(ids[0], { parentId: src.id });
        const appended = await titles(src.id);
        await chrome.bookmarks.removeTree(src.id);
        await chrome.bookmarks.removeTree(dst.id);
        return { afterMove, afterUndo, appended };
      })()`);
      if (order.afterMove !== 'AC|BD') throw new Error(`after Organize: ${order.afterMove}`);
      if (order.afterUndo !== 'ABCD') throw new Error(`after Undo: ${order.afterUndo}`);
      if (order.appended !== 'BCDA') throw new Error(`append without index: ${order.appended}`);
    });

    // 5. Rendered text only (external pre-ship review, P1).
    await check('Page extractor skips hidden, collapsed, transparent and clipped text', async () => {
      const page = await openExtensionPage(cdp, `${base}/src/options/options.html`);
      await waitFor(() => cdp.evaluate(page.sessionId, 'document.readyState === "complete"'), 'page ready');
      const out = await cdp.evaluate(page.sessionId, `(async () => {
        const { extractPageSignalsInTab } = await import(chrome.runtime.getURL('src/core/page-extractor.js'));
        document.body.innerHTML = ${JSON.stringify(EXTRACTOR_FIXTURE)};
        const s = extractPageSignalsInTab();
        return { headings: s.headings, snippet: s.snippet };
      })()`);
      await cdp.send('Target.closeTarget', { targetId: page.targetId });
      if (JSON.stringify(out.headings) !== JSON.stringify(['Visible Heading Alpha'])) {
        throw new Error(`headings: ${JSON.stringify(out.headings)}`);
      }
      if (/secret/i.test(out.snippet) || !/Visible paragraph/.test(out.snippet)) throw new Error(`snippet: ${out.snippet}`);
    });

    // 6. LRU in real storage (external pre-ship review, P2).
    await check('500-site habit cap evicts the least recently used site in real browser storage', async () => {
      const page = await openExtensionPage(cdp, `${base}/src/options/options.html`);
      await waitFor(() => cdp.evaluate(page.sessionId, 'document.readyState === "complete"'), 'page ready');
      const out = await cdp.evaluate(page.sessionId, `(async () => {
        const s = await import(chrome.runtime.getURL('src/core/settings.js'));
        await s.clearLocalLearningData();
        const site = (i) => 'site' + String(i).padStart(3, '0') + '.test';
        for (let i = 0; i < 500; i++) await s.recordFeedbackBoost(site(i), '10');
        await s.recordFeedbackBoost(site(0), '10');
        await s.recordFeedbackBoost('site500.test', '10');
        const b = await s.loadFeedbackBoosts();
        const res = { count: Object.keys(b).length, kept: b[site(0)]?.['10'] ?? null, evicted: !(site(1) in b), added: Boolean(b['site500.test']) };
        await s.clearLocalLearningData();
        return res;
      })()`);
      await cdp.send('Target.closeTarget', { targetId: page.targetId });
      if (out.count !== 500 || out.kept !== 2 || !out.evicted || !out.added) throw new Error(JSON.stringify(out));
    });

    // 7. Save visible, and focus never hidden behind the pinned Save row (external pre-ship review, P2).
    await check('Popup at 400x600: Save visible; Tab focus never hidden behind the pinned Save row', async () => {
      const popup = await openExtensionPage(cdp, `${base}/src/popup/popup.html`);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 600, deviceScaleFactor: 1, mobile: false }, popup.sessionId);
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, popup.sessionId);
      await waitFor(() => cdp.evaluate(popup.sessionId, 'document.getElementById("engine-meta").textContent !== "Analyzing…"'), 'popup init');
      await waitFor(() => cdp.evaluate(popup.sessionId, STYLES_READY), 'popup styles');
      const save = await cdp.evaluate(popup.sessionId, `(() => {
        const b = document.getElementById('save-btn');
        const r = b.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { rendered: b.checkVisibility() && r.width > 0 && r.height > 0, inView: r.top >= 0 && r.bottom <= innerHeight, hit: Boolean(hit && b.contains(hit)) };
      })()`);
      if (!save.rendered || !save.inView || !save.hit) throw new Error(`Save button: ${JSON.stringify(save)}`);
      // A long checklist (like the Passkeys demo) so the body scrolls under the pinned row.
      await cdp.evaluate(popup.sessionId, `(() => {
        document.getElementById('cluster-card').hidden = false;
        document.getElementById('cluster-name-row').hidden = false;
        document.getElementById('cluster-items-list').innerHTML = Array.from({ length: 8 }, (_, i) =>
          '<div class="cluster-item-row"><input type="checkbox" id="smoke-c' + i + '"><label for="smoke-c' + i + '">Loose bookmark ' + (i + 1) + '</label></div>').join('');
        document.getElementById('cluster-apply-btn').textContent = 'Move 8 into a new folder';
        document.getElementById('new-folder-panel').hidden = false;
        document.activeElement?.blur();
        document.querySelector('.popup-main').scrollTop = 0;
        return true;
      })()`);
      const hidden = [];
      for (let i = 0; i < 40; i++) {
        for (const type of ['keyDown', 'keyUp']) {
          await cdp.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }, popup.sessionId);
        }
        const covered = await cdp.evaluate(popup.sessionId, `(() => {
          const a = document.activeElement;
          if (!a || a === document.body) return '';
          const r = a.getBoundingClientRect();
          if (!r.width || !r.height) return '';
          const owns = (p) => p && (a === p || a.contains(p) || [...(a.labels || [])].some((l) => l.contains(p)));
          const pts = [[0.5, 0.5], [0.2, 0.2], [0.8, 0.8]].map(([x, y]) => document.elementFromPoint(r.left + r.width * x, r.top + r.height * y));
          return pts.some(owns) ? '' : (a.id || a.className || a.tagName) + '@' + Math.round(r.top) + 'px';
        })()`);
        if (covered) hidden.push(covered);
      }
      await cdp.send('Target.closeTarget', { targetId: popup.targetId });
      if (hidden.length) throw new Error(`focused but entirely hidden: ${[...new Set(hidden)].join(', ')}`);
    });

    // 8. 12 px type floor in Settings, including inline code inside 12 px hints (external review, P2).
    await check('Settings text is never smaller than 12 px (setup help open)', async () => {
      const page = await openExtensionPage(cdp, `${base}/src/options/options.html`);
      await waitFor(() => cdp.evaluate(page.sessionId, '!document.getElementById("save-settings-btn").disabled'), 'Settings init');
      await waitFor(() => cdp.evaluate(page.sessionId, STYLES_READY), 'Settings styles');
      const small = await cdp.evaluate(page.sessionId, `(() => {
        document.querySelectorAll('details').forEach((d) => { d.open = true; });
        const out = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const text = walker.currentNode.nodeValue.trim();
          const el = walker.currentNode.parentElement;
          if (!text || !el || !el.checkVisibility()) continue;
          const size = parseFloat(getComputedStyle(el).fontSize);
          if (size < 12) out.push(size.toFixed(1) + 'px "' + text.slice(0, 24) + '"');
        }
        return out;
      })()`);
      await cdp.send('Target.closeTarget', { targetId: page.targetId });
      if (small.length) throw new Error(`below 12 px: ${small.slice(0, 5).join('; ')}`);
    });

    // 9. Real popup Organize/Undo against a real page (external review P1: Undo deleted later edits).
    await check('Real popup: Undo removes an unchanged new folder, keeps one renamed and moved after Organize', async () => {
      const server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(UNDO_PAGE_HTML);
      });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const pageUrl = `http://127.0.0.1:${server.address().port}/df64`;
      const sw = (expr) => cdp.evaluate(swSession, expr);
      const barTitles = () => sw(`chrome.bookmarks.getChildren('1').then((c) => c.map((n) => n.title))`);
      let helper = null;
      try {
        await sw(`(async () => {
          for (const [i, title] of ${JSON.stringify(UNDO_BAR)}.entries()) {
            await chrome.bookmarks.create({ parentId: '1', title, url: 'https://bar.test/' + i });
          }
          return true;
        })()`);
        await cdp.send('Target.createTarget', { url: pageUrl });
        await waitFor(() => sw(`chrome.tabs.query({ url: ${JSON.stringify(pageUrl)} }).then((t) => t[0]?.status === 'complete')`), 'fixture tab');
        helper = await openExtensionPage(cdp, `${base}/src/options/options.html`);
        await waitFor(() => cdp.evaluate(helper.sessionId, 'document.readyState === "complete"'), 'helper page');

        const organizeThenUndo = async (folderName, editAfterOrganize) => {
          // A review token points the popup at the fixture tab, exactly as the right-click fallback does.
          const token = await cdp.evaluate(helper.sessionId, `(async () => {
            const { storeReviewHandle } = await import(chrome.runtime.getURL('src/core/session-store.js'));
            const [tab] = await chrome.tabs.query({ url: ${JSON.stringify(pageUrl)} });
            return storeReviewHandle(tab);
          })()`);
          const popup = await openExtensionPage(cdp, `${base}/src/popup/popup.html?reviewToken=${encodeURIComponent(token)}`);
          const ui = (expr) => cdp.evaluate(popup.sessionId, expr);
          try {
            await waitFor(() => ui('document.getElementById("engine-meta").textContent !== "Analyzing…"'), 'popup init');
            if (await ui('document.getElementById("cluster-card").hidden')) throw new Error('cluster card not offered for the fixture page');
            await ui(`(() => {
              const name = document.getElementById('cluster-name-input');
              name.value = ${JSON.stringify(folderName)};
              name.dispatchEvent(new Event('input', { bubbles: true }));
              document.getElementById('cluster-select-all-btn').click();
              return true;
            })()`);
            await waitFor(() => ui('/move 3 into/.test(document.getElementById("cluster-apply-btn").textContent)'), 'all three selected');
            await ui('document.getElementById("cluster-apply-btn").click(), true');
            await waitFor(() => ui('/moved 3 bookmarks/.test(document.getElementById("status-banner").textContent)'), 'organize done');
            const created = await sw(`(async () => {
              const folder = (await chrome.bookmarks.getChildren('1')).find((n) => !n.url && n.title === ${JSON.stringify(folderName)});
              const page = folder && (await chrome.bookmarks.getChildren(folder.id)).find((n) => n.url === ${JSON.stringify(pageUrl)});
              return { folderId: folder?.id || null, pageId: page?.id || null };
            })()`);
            if (!created.folderId || !created.pageId) throw new Error(`Organize did not create the folder and page bookmark: ${JSON.stringify(created)}`);
            if (editAfterOrganize) {
              await sw(`(async () => {
                await chrome.bookmarks.update(${JSON.stringify(created.pageId)}, { title: 'My grinder notes' });
                await chrome.bookmarks.update(${JSON.stringify(created.folderId)}, { title: 'Grinders' });
                await chrome.bookmarks.move(${JSON.stringify(created.folderId)}, { parentId: '2' });
                return true;
              })()`);
            }
            await ui('document.getElementById("cluster-undo-btn").click(), true');
            await waitFor(() => ui('/original position/.test(document.getElementById("status-banner").textContent)'), 'undo done');
            const status = await ui('document.getElementById("status-banner").textContent');
            const after = await sw(`(async () => {
              const get = async (id) => { try { return (await chrome.bookmarks.get(id))[0]; } catch { return null; } };
              const folder = await get(${JSON.stringify(created.folderId)});
              const page = await get(${JSON.stringify(created.pageId)});
              return { folder: folder && { title: folder.title, parentId: folder.parentId }, page: page && { title: page.title, parentId: page.parentId } };
            })()`);
            return { created, after, status, bar: await barTitles() };
          } finally {
            await cdp.send('Target.closeTarget', { targetId: popup.targetId }).catch(() => {});
          }
        };

        // Round 1: unchanged, so Undo removes what it created and restores the bar exactly.
        const plain = await organizeThenUndo('Coffee Gear', false);
        if (JSON.stringify(plain.bar) !== JSON.stringify(UNDO_BAR)) throw new Error(`bar after plain Undo: ${JSON.stringify(plain.bar)}`);
        if (plain.after.folder || plain.after.page) throw new Error(`plain Undo left: ${JSON.stringify(plain.after)}`);

        // Round 2: renamed bookmark, renamed and moved folder; Undo restores the bar and keeps both.
        const edited = await organizeThenUndo('Coffee Gear', true);
        if (JSON.stringify(edited.bar) !== JSON.stringify(UNDO_BAR)) throw new Error(`bar after edited Undo: ${JSON.stringify(edited.bar)}`);
        if (edited.after.folder?.title !== 'Grinders' || edited.after.folder?.parentId !== '2') {
          throw new Error(`edited folder not kept: ${JSON.stringify(edited.after)}`);
        }
        if (edited.after.page?.title !== 'My grinder notes' || edited.after.page?.parentId !== edited.created.folderId) {
          throw new Error(`edited bookmark not kept: ${JSON.stringify(edited.after)}`);
        }
        if (!/kept the new folder or bookmark you changed/.test(edited.status)) throw new Error(`status: ${edited.status}`);
      } finally {
        if (helper) await cdp.send('Target.closeTarget', { targetId: helper.targetId }).catch(() => {});
        server.close();
        await sw(`(async () => {
          for (const root of ['1', '2']) {
            for (const n of await chrome.bookmarks.getChildren(root)) await chrome.bookmarks.removeTree(n.id).catch(() => {});
          }
          return true;
        })()`).catch(() => {});
      }
    });
  } finally {
    if (cdp) {
      await cdp.send('Browser.close').catch(() => {});
      cdp.close();
    }
    await Promise.race([new Promise((r) => proc.once('exit', r)), new Promise((r) => setTimeout(r, 8000))]);
    if (proc.exitCode === null) proc.kill('SIGTERM');
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `\n${failed} of ${results.length} browser checks FAILED` : `\nAll ${results.length} browser checks passed`);
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`Browser smoke test failed: ${err?.stack || err}`);
  process.exitCode = 1;
});
