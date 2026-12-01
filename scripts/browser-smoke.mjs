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
 *
 * Usage: node scripts/browser-smoke.mjs   (BRAVE_BIN or CHROME_BIN to choose the browser)
 * Uses a throwaway profile; your own browser profile is never touched.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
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
  fs.copyFileSync(path.join(PROJECT_ROOT, 'manifest.json'), path.join(dir, 'manifest.json'));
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
