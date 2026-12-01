#!/usr/bin/env node
/**
 * Generates the Chrome Web Store screenshots (1280x800) and small promo tile (440x280).
 *
 * The screenshots run the REAL extension pages — src/popup/popup.html and src/options/options.html
 * with their shipped CSS and JavaScript — inside headless Brave/Chromium. Only the chrome.* browser
 * APIs are replaced, by an in-page stub fed with sample bookmarks and settings (and, for screenshot 1,
 * a sample local-model reply). Interactions such as "Select all" and "Test & verify model" are real
 * clicks on the real controls. The popup is shown at most 600 px tall, the height cap Chrome and Brave
 * apply to action popups, so a scrolled popup in a screenshot is what users really see.
 *
 * Usage: node scripts/generate-store-assets.mjs
 * Browser: BRAVE_BIN or CHROME_BIN, else Brave / Chrome / Chromium in /Applications.
 * Requires macOS `sips` to downsample the 2x captures to the exact store sizes.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
const OUT_DIR = path.join(PROJECT_ROOT, 'store-assets');
const ICON_128_B64 = fs.readFileSync(path.join(PROJECT_ROOT, 'icons/icon-128.png')).toString('base64');
const ICON_48_B64 = fs.readFileSync(path.join(PROJECT_ROOT, 'icons/icon-48.png')).toString('base64');

const CAPTURE_SCALE = 2;
const POPUP_MAX_HEIGHT = 600;
const BROWSER_CANDIDATES = [
  process.env.BRAVE_BIN,
  process.env.CHROME_BIN,
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium'
].filter(Boolean);

// ---------------------------------------------------------------------------------------------
// Sample data. Folder/bookmark titles are illustrative; nothing here is user data.
// ---------------------------------------------------------------------------------------------
const bm = (title, url) => ({ title, url });
const folder = (id, title, children) => ({ id, title, children });

const DEFAULT_SETTINGS = {
  engineMode: 'local-only',
  provider: 'ollama',
  endpoint: 'http://localhost:11434',
  model: '',
  modelSource: 'manual',
  sendExtendedContext: false,
  autoSelectHighConfidence: true,
  autoSelectThreshold: 0.72,
  suggestCleanTitle: true,
  suggestCluster: true
};
const LOCAL_MODEL_SETTINGS = { ...DEFAULT_SETTINGS, engineMode: 'auto', model: 'llama3.2:3b' };

const SCENARIOS = {
  // Screenshot 1: built-in ranking refined by a local model, with a clean-title suggestion.
  suggestions: {
    tab: {
      id: 7,
      url: 'https://github.com/tokio-rs/axum',
      title: 'GitHub - tokio-rs/axum: Ergonomic and modular web framework built with Tokio, Tower, and Hyper',
      incognito: false
    },
    dom: {
      capturedUrl: 'https://github.com/tokio-rs/axum',
      contentType: 'text/html',
      isPdfWrapper: false,
      title: 'GitHub - tokio-rs/axum: Ergonomic and modular web framework built with Tokio, Tower, and Hyper',
      ogTitle: '',
      description: 'Ergonomic and modular web framework built with Tokio, Tower, and Hyper',
      keywords: '',
      siteName: 'GitHub',
      headings: ['axum', 'High level features'],
      snippet: 'axum is a web application framework that focuses on ergonomics and modularity.'
    },
    bar: [
      folder('100', 'Dev', [
        folder('110', 'Rust', [
          bm('Tokio tutorial', 'https://tokio.rs/tokio/tutorial'),
          bm('Tower middleware guide', 'https://docs.rs/tower/latest/tower/'),
          bm('Serde documentation', 'https://serde.rs/'),
          bm('The Rust Programming Language', 'https://doc.rust-lang.org/book/'),
          bm('Rust by Example', 'https://doc.rust-lang.org/rust-by-example/'),
          bm('crates.io: Rust package registry', 'https://crates.io/'),
          bm('Hyper HTTP library guide', 'https://hyper.rs/guides/'),
          bm('Rustlings exercises', 'https://github.com/rust-lang/rustlings'),
          bm('This Week in Rust', 'https://this-week-in-rust.org/'),
          bm('Clippy lints', 'https://rust-lang.github.io/rust-clippy/'),
          bm('The Cargo Book', 'https://doc.rust-lang.org/cargo/'),
          bm('Async Rust book', 'https://rust-lang.github.io/async-book/')
        ]),
        folder('120', 'Backend & APIs', [
          bm('HTTP routing patterns', 'https://backend.example/routing'),
          bm('REST API design guide', 'https://backend.example/rest'),
          bm('gRPC basics', 'https://grpc.io/docs/what-is-grpc/introduction/'),
          bm('OpenAPI specification', 'https://spec.openapis.org/oas/latest.html'),
          bm('Rate limiting strategies', 'https://backend.example/rate-limits'),
          bm('Postgres connection pooling', 'https://backend.example/pooling')
        ]),
      ]),
      folder('140', 'Recipes', [bm('Sourdough hydration guide', 'https://baking.example/sourdough')])
    ],
    other: [
      folder('210', 'Reading List', [
        bm('Designing Data-Intensive Applications notes', 'https://reading.example/ddia'),
        bm('Systems design primer', 'https://reading.example/primer')
      ])
    ],
    local: { bp_settings_v1: LOCAL_MODEL_SETTINGS, bp_last_folder_id: '110' },
    granted: ['http://localhost/*'],
    llmDelayMs: 300,
    llmResponse: {
      ok: true,
      model: 'llama3.2:3b',
      elapsedMs: 900,
      suggestions: [
        { id: '110', title: 'Rust', path: 'Bookmarks Bar / Dev / Rust', isRootContainer: false, directBookmarkCount: 12, confidence: 0.94, reason: 'Rust web framework docs', source: 'llm' },
        { id: '120', title: 'Backend & APIs', path: 'Bookmarks Bar / Dev / Backend & APIs', isRootContainer: false, directBookmarkCount: 6, confidence: 0.62, reason: 'HTTP routing and handlers', source: 'llm' },
        { id: '210', title: 'Reading List', path: 'Other Bookmarks / Reading List', isRootContainer: false, directBookmarkCount: 2, confidence: 0.38, reason: 'General technical reference', source: 'llm' }
      ],
      newFolder: null,
      cleanTitle: 'tokio-rs/axum — Ergonomic Rust web framework'
    }
  },

  // Screenshot 2: dark mode, loose-bookmark cluster with an editable folder name.
  cluster: {
    tab: {
      id: 8,
      url: 'https://coffee-lab.example/reviews/df64-gen-2',
      title: 'DF64 Espresso Grinder Review',
      incognito: false
    },
    dom: {
      capturedUrl: 'https://coffee-lab.example/reviews/df64-gen-2',
      contentType: 'text/html',
      isPdfWrapper: false,
      title: 'DF64 Espresso Grinder Review',
      ogTitle: '',
      description: 'Espresso grinder review',
      keywords: '',
      siteName: '',
      headings: ['Espresso Grinder'],
      snippet: ''
    },
    bar: [
      folder('300', 'Dev', [folder('310', 'Rust', [bm('Tokio tutorial', 'https://tokio.rs/tokio/tutorial')])]),
      folder('330', '🔥', [
        bm('Light-roast espresso shot yield guide', 'https://coffee-lab.example/yield'),
        bm('Puck prep tools compared', 'https://coffee-lab.example/puck-prep'),
        bm('Pressure profiling basics', 'https://coffee-lab.example/pressure')
      ]),
      folder('340', 'Recipes', [bm('Sourdough hydration guide', 'https://baking.example/sourdough')]),
      folder('350', 'Travel', [bm('Kyoto itinerary', 'https://travel.example/kyoto')]),
      bm('Niche Zero Espresso Grinder Review', 'https://grinders.example/niche-zero'),
      bm('Weather radar', 'https://weather.example/radar'),
      bm('Best Burr Grinders for Espresso', 'https://grinders.example/best-burr'),
      bm('Espresso Grinder Buying Guide', 'https://grinders.example/buying-guide')
    ],
    other: [],
    local: { bp_settings_v1: DEFAULT_SETTINGS, bp_last_folder_id: '330' },
    granted: []
  },

  // Screenshot 3: Settings after a successful "Test & verify model".
  settings: {
    tab: { id: 9, url: 'about:blank', title: '', incognito: false },
    dom: {},
    bar: [
      folder('500', 'Dev', [
        folder('510', 'Rust', [bm('Tokio tutorial', 'https://tokio.rs/tokio/tutorial'), bm('Serde documentation', 'https://serde.rs/')]),
        folder('520', 'Backend & APIs', [bm('REST API design guide', 'https://backend.example/rest')])
      ]),
      folder('530', 'Recipes', [bm('Sourdough hydration guide', 'https://baking.example/sourdough')]),
      folder('540', 'Travel', [bm('Kyoto itinerary', 'https://travel.example/kyoto')])
    ],
    other: [folder('610', 'Reading List', [bm('Systems design primer', 'https://reading.example/primer')])],
    local: {
      bp_settings_v1: LOCAL_MODEL_SETTINGS,
      bp_feedback_boosts_v1: { 'github.com': { 510: 3 }, 'tokio.rs': { 510: 2 }, 'baking.example': { 530: 1 } }
    },
    granted: ['http://localhost/*'],
    testResponse: {
      ok: true,
      models: [
        { name: 'llama3.2:3b', size: 2.0e9 },
        { name: 'qwen2.5:3b', size: 1.9e9 },
        { name: 'gemma3:4b', size: 3.3e9 }
      ],
      remoteModels: [],
      filteredRemoteCount: 0,
      testedModel: 'llama3.2:3b',
      verified: true,
      probeError: '',
      probeHint: '',
      probeMs: 820
    }
  }
};

/**
 * Installed in the page BEFORE the extension's own scripts run. Self-contained: it is serialized
 * with Function.prototype.toString, so it must not reference anything outside its parameter.
 */
function installChromeStub(sc) {
  const nodes = new Map();
  let nextId = 9000;
  const add = (spec, parentId) => {
    const node = {
      id: String(spec.id ?? ++nextId),
      parentId: parentId === null ? undefined : String(parentId),
      title: spec.title || '',
      dateAdded: 1764000000000
    };
    if (spec.url) node.url = spec.url;
    else node.children = [];
    if (spec.folderType) node.folderType = spec.folderType;
    nodes.set(node.id, node);
    if (parentId !== null) nodes.get(String(parentId)).children.push(node.id);
    for (const child of spec.children || []) add(child, node.id);
  };
  add({ id: '0', title: '' }, null);
  add({ id: '1', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', children: sc.bar || [] }, '0');
  add({ id: '2', title: 'Other Bookmarks', folderType: 'other', children: sc.other || [] }, '0');

  const indexOf = (n) => (n.parentId ? nodes.get(n.parentId).children.indexOf(n.id) : 0);
  const view = (n) => {
    const out = { id: n.id, index: indexOf(n), title: n.title, dateAdded: n.dateAdded };
    if (n.parentId) out.parentId = n.parentId;
    if (n.url) out.url = n.url;
    if (n.folderType) out.folderType = n.folderType;
    return out;
  };
  const tree = (n) => {
    const out = view(n);
    if (n.children) out.children = n.children.map((id) => tree(nodes.get(id)));
    return out;
  };
  const mustGet = (id) => {
    const n = nodes.get(String(id));
    if (!n) throw new Error("Can't find bookmark for id.");
    return n;
  };
  const insert = (parent, id, index) => {
    if (index === undefined) parent.children.push(id);
    else parent.children.splice(Math.min(index, parent.children.length), 0, id);
  };

  const stores = { local: { ...(sc.local || {}) }, session: {} };
  const area = (name) => ({
    async get(key) {
      const s = stores[name];
      if (key == null) return { ...s };
      if (typeof key === 'string') return { [key]: s[key] };
      if (Array.isArray(key)) return Object.fromEntries(key.map((k) => [k, s[k]]));
      return Object.fromEntries(Object.keys(key).map((k) => [k, s[k] ?? key[k]]));
    },
    async set(obj) { Object.assign(stores[name], obj); },
    async remove(key) { for (const k of [].concat(key)) delete stores[name][k]; },
    async clear() { stores[name] = {}; }
  });
  const event = () => ({ addListener() {}, removeListener() {}, hasListener() { return false; } });

  const api = {
    runtime: {
      id: 'abcdefghijklmnopabcdefghijklmnop',
      lastError: undefined,
      getURL: (p) => `/${p}`,
      openOptionsPage() {},
      onMessage: event(),
      connect() {
        if (!sc.llmResponse) throw new Error('No local server in this scenario.');
        const listeners = [];
        return {
          onMessage: { addListener(fn) { listeners.push(fn); } },
          onDisconnect: { addListener() {} },
          postMessage() { setTimeout(() => listeners.forEach((fn) => fn(sc.llmResponse)), sc.llmDelayMs || 300); },
          disconnect() {}
        };
      },
      async sendMessage() {
        return sc.testResponse || { ok: false, models: [], error: 'Not available in this scenario.' };
      }
    },
    tabs: {
      async query() { return [{ ...sc.tab }]; },
      async get(id) { return { ...sc.tab, id }; }
    },
    scripting: {
      async executeScript() { return [{ result: { ...sc.dom } }]; }
    },
    bookmarks: {
      async getTree() { return [tree(nodes.get('0'))]; },
      async get(id) { return [view(mustGet(id))]; },
      async getChildren(id) { return mustGet(id).children.map((cid) => view(nodes.get(cid))); },
      async create({ parentId, title, url, index }) {
        const n = { id: String(++nextId), parentId: String(parentId), title: title || '', dateAdded: Date.now() };
        if (url) n.url = url;
        else n.children = [];
        nodes.set(n.id, n);
        insert(mustGet(parentId), n.id, index);
        return view(n);
      },
      async move(id, { parentId, index }) {
        const n = mustGet(id);
        const from = mustGet(n.parentId);
        from.children.splice(from.children.indexOf(n.id), 1);
        n.parentId = String(parentId);
        insert(mustGet(parentId), n.id, index);
        return view(n);
      },
      async update(id, changes) { Object.assign(mustGet(id), changes); return view(mustGet(id)); },
      async remove(id) {
        const n = mustGet(id);
        if (n.children && n.children.length) throw new Error("Can't remove non-empty folder.");
        const parent = mustGet(n.parentId);
        parent.children.splice(parent.children.indexOf(n.id), 1);
        nodes.delete(n.id);
      }
    },
    storage: { local: area('local'), session: area('session'), onChanged: event() },
    permissions: {
      async contains({ origins = [] } = {}) { return origins.every((o) => (sc.granted || []).includes(o)); },
      async request() { return true; },
      async remove() { return true; },
      onAdded: event(),
      onRemoved: event()
    }
  };
  // Ordinary Chromium pages already define window.chrome; replace it outright.
  Object.defineProperty(window, 'chrome', { value: api, configurable: true, writable: true });
}

// ---------------------------------------------------------------------------------------------
// Scenes: marketing layout around the live extension page in an iframe.
// ---------------------------------------------------------------------------------------------
const SCENE_STEPS = {
  // Wait for the local-model reply to be applied.
  suggestions: `
    await until(() => doc().getElementById('engine-meta').textContent.startsWith('llama3.2'));
    await sleep(250);
    fitPopup();
    assertActionsVisible();
    assertMinFontSize(12);
  `,
  // Wait for the cluster card, then use the real "Select all" control.
  cluster: `
    await until(() => !doc().getElementById('cluster-card').hidden && doc().getElementById('engine-meta').textContent !== 'Analyzing…');
    doc().getElementById('cluster-select-all-btn').click();
    const nameInput = doc().getElementById('cluster-name-input');
    nameInput.value = 'Espresso Grinders';
    nameInput.dispatchEvent(new frame.contentWindow.Event('input', { bubbles: true }));
    await sleep(150);
    fitPopup();
    // Content taller than the 600 px cap scrolls inside the dialog body (header, Save/Cancel and
    // footer stay pinned). Scroll the body to the first section edge that still shows the whole
    // cluster card above the pinned actions row, so no row is cut in half at the top.
    const body = doc().querySelector('.popup-main');
    const bodyTop = body.getBoundingClientRect().top;
    const visible = body.clientHeight - doc().querySelector('.actions-row').getBoundingClientRect().height;
    const offsetOf = (node) => node.getBoundingClientRect().top - bodyTop + body.scrollTop;
    const card = doc().getElementById('cluster-card');
    const needed = Math.max(0, offsetOf(card) + card.getBoundingClientRect().height + 12 - visible);
    // Section edges get a 10 px margin; chips and the card sit closer together, so 4 px keeps the
    // previous chip's border out of view.
    const edges = [
      ...[
        doc().getElementById('url-preview'),
        doc().getElementById('bookmark-title').closest('.form-group'),
        doc().querySelector('.suggestions-section')
      ].map((node) => offsetOf(node) - 10),
      ...[...doc().querySelectorAll('.suggestion-chip'), card].map((node) => offsetOf(node) - 4)
    ].sort((a, b) => a - b);
    body.scrollTop = needed === 0 ? 0 : edges.find((top) => top >= needed) ?? needed;
    await sleep(100);
    assertActionsVisible();
    assertMinFontSize(12);
  `,
  // Use the real "Test & verify model" button.
  settings: `
    await until(() => !doc().getElementById('save-settings-btn').disabled);
    doc().getElementById('detect-models-btn').click();
    await until(() => /Verified/.test(doc().getElementById('connection-result').textContent));
    const fieldset = doc().getElementById('llm-fieldset').getBoundingClientRect();
    // Stop inside the 16 px gap above the card so no sliver of the previous card shows.
    doc().scrollingElement.scrollTop = Math.max(0, fieldset.top - 12);
    await sleep(150);
  `
};

function sceneScript(stepsKey) {
  return `
<script>
(async () => {
  const frame = document.getElementById('ui');
  const doc = () => frame.contentDocument;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 10000) => {
    const started = Date.now();
    while (Date.now() - started < ms) {
      try { if (fn()) return; } catch { /* not ready */ }
      await sleep(50);
    }
    throw new Error('Scene timed out waiting for: ' + fn.toString());
  };
  const fitPopup = () => {
    // Measure the dialog itself, not the document: the document is never shorter than the frame,
    // so a short popup would otherwise read as 600 px and show blank space below the footer.
    // The dialog body scrolls internally, so true content height = dialog height + hidden body overflow.
    // Like the browser, size the frame to the dialog, up to the 600 px cap.
    const shell = doc().querySelector('.popup-shell');
    const body = doc().querySelector('.popup-main');
    const overflow = body ? body.scrollHeight - body.clientHeight : 0;
    const shellHeight = Math.ceil(shell.getBoundingClientRect().height);
    window.__popupContentHeight = shellHeight + overflow;
    frame.style.height = Math.min(shellHeight, ${POPUP_MAX_HEIGHT}) + 'px';
  };
  // Finding 12 guard: no rendered popup text smaller than minPx.
  const assertMinFontSize = (minPx) => {
    const walker = doc().createTreeWalker(doc().body, 4 /* NodeFilter.SHOW_TEXT */);
    const offenders = [];
    while (walker.nextNode()) {
      const text = walker.currentNode.nodeValue.trim();
      const parent = walker.currentNode.parentElement;
      if (!text || !parent || parent.getClientRects().length === 0) continue;
      const size = parseFloat(frame.contentWindow.getComputedStyle(parent).fontSize);
      if (size < minPx) offenders.push(size + 'px "' + text.slice(0, 30) + '"');
    }
    if (offenders.length) throw new Error('Popup text below ' + minPx + 'px: ' + offenders.slice(0, 6).join('; '));
  };
  // Finding 7 guard: Save and Cancel must be fully inside the visible popup and not covered.
  const assertActionsVisible = () => {
    for (const id of ['save-btn', 'cancel-btn']) {
      const node = doc().getElementById(id);
      const r = node.getBoundingClientRect();
      if (r.top < 0 || r.bottom > frame.clientHeight) {
        throw new Error('#' + id + ' is outside the visible popup (' + Math.round(r.top) + '–' + Math.round(r.bottom) + 'px of ' + frame.clientHeight + ')');
      }
      const hit = doc().elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!hit || !node.contains(hit)) throw new Error('#' + id + ' is covered by another element');
    }
  };
  await until(() => doc() && doc().readyState === 'complete' && doc().body && doc().body.childElementCount > 0);
  await doc().fonts.ready;
  ${SCENE_STEPS[stepsKey]}
  await document.fonts.ready;
  window.__sceneReady = true;
})().catch((err) => { window.__sceneError = String((err && err.stack) || err); });
</script>`;
}

const FONT_STACK = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

function sceneSuggestions() {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><style>
* { box-sizing: border-box; }
html, body { margin: 0; }
body {
  inline-size: 1280px; block-size: 800px; overflow: hidden;
  background: linear-gradient(135deg, #fff5f2 0%, #f5f3ff 52%, #eef4ff 100%);
  display: grid; grid-template-columns: 1fr 400px; align-items: center; gap: 72px;
  padding: 48px 96px 48px 64px; font-family: ${FONT_STACK}; color-scheme: light;
}
.left { display: flex; flex-direction: column; gap: 24px; }
.eyebrow { display: inline-flex; align-items: center; gap: 10px; align-self: flex-start; padding: 7px 14px;
  border-radius: 999px; background: #fff; border: 1px solid #e2e5ee; font-size: 14px; font-weight: 700; color: #c2321b;
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.05); }
.eyebrow img { border-radius: 5px; }
h1 { margin: 0; font-size: 48px; line-height: 1.1; letter-spacing: -0.03em; color: #14171f; font-weight: 800; }
.sub { margin: 0; font-size: 20px; line-height: 1.48; color: #464e5f; max-width: 580px; }
.cards { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; margin-top: 6px; }
.card { background: rgba(255, 255, 255, 0.9); border: 1px solid #e2e5ee; border-radius: 14px; padding: 16px 18px;
  box-shadow: 0 6px 20px rgba(15, 23, 42, 0.04); }
.card strong { display: block; font-size: 15px; color: #14171f; margin-bottom: 4px; }
.card span { font-size: 13.5px; color: #525866; line-height: 1.4; }
.frame { inline-size: 400px; border-radius: 14px; overflow: hidden; background: #fff; border: 1px solid #d5dae5;
  box-shadow: 0 24px 64px rgba(17, 24, 39, 0.18), 0 4px 14px rgba(17, 24, 39, 0.08); }
iframe { display: block; border: 0; inline-size: 400px; block-size: ${POPUP_MAX_HEIGHT}px; }
</style></head><body>
  <div class="left">
    <div class="eyebrow"><img src="data:image/png;base64,${ICON_48_B64}" width="22" height="22" alt="">Bookmark Pilot · Private Browser Bookmarks</div>
    <h1>The right bookmark folder, suggested instantly.</h1>
    <p class="sub">Stop hunting through nested folders or dumping links into your bookmarks bar. Bookmark Pilot learns from your existing folders and suggests the best match as you save.</p>
    <div class="cards">
      <div class="card"><strong>Instant folder ranking</strong><span>Matches folder paths, saved bookmarks, and domains with clear match reasons.</span></div>
      <div class="card"><strong>One-click clean titles</strong><span>Strips site clutter and unread badges without overwriting what you type.</span></div>
      <div class="card"><strong>Keyboard-first speed</strong><span>Press Alt+Shift+D (Option+Shift+D on Mac), tap 1–3, and hit Enter to save.</span></div>
      <div class="card"><strong>Strictly private</strong><span>No developer servers or accounts. Optional refinement uses only a model server on your own computer.</span></div>
    </div>
  </div>
  <div class="frame"><iframe id="ui" src="/capture/popup.html?scenario=suggestions" title="Bookmark Pilot popup"></iframe></div>
  ${sceneScript('suggestions')}
</body></html>`;
}

function sceneCluster() {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><style>
* { box-sizing: border-box; }
html, body { margin: 0; }
body {
  inline-size: 1280px; block-size: 800px; overflow: hidden;
  background: radial-gradient(circle at 80% 10%, #2b1d3d 0%, #161822 55%, #12131a 100%);
  display: grid; grid-template-columns: 400px 1fr; align-items: center; gap: 72px;
  padding: 48px 64px 48px 96px; font-family: ${FONT_STACK}; color-scheme: dark;
}
.right { display: flex; flex-direction: column; gap: 22px; }
.eyebrow { align-self: flex-start; padding: 7px 14px; border-radius: 999px; background: rgba(179, 146, 255, 0.14);
  border: 1px solid rgba(179, 146, 255, 0.45); font-size: 14px; font-weight: 700; color: #cdb8ff; }
h1 { margin: 0; font-size: 46px; line-height: 1.1; letter-spacing: -0.03em; color: #f4f5f8; font-weight: 800; }
.sub { margin: 0; font-size: 19px; line-height: 1.5; color: #b6bdcc; max-width: 560px; }
.cards { display: flex; flex-direction: column; gap: 12px; margin-top: 4px; }
.card { background: rgba(255, 255, 255, 0.05); border: 1px solid rgba(255, 255, 255, 0.1); border-radius: 14px; padding: 15px 18px; }
.card strong { display: block; font-size: 15.5px; color: #f2f4f8; margin-bottom: 4px; }
.card span { font-size: 14px; color: #aab2c3; line-height: 1.4; }
.frame { inline-size: 400px; border-radius: 14px; overflow: hidden; background: #15171c; border: 1px solid #343a4a;
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.55); }
iframe { display: block; border: 0; inline-size: 400px; block-size: ${POPUP_MAX_HEIGHT}px; }
</style></head><body>
  <div class="frame"><iframe id="ui" src="/capture/popup.html?scenario=cluster" title="Bookmark Pilot popup"></iframe></div>
  <div class="right">
    <div class="eyebrow">Smart cleanup · Native dark mode</div>
    <h1>Turn a messy bookmarks bar into tidy folders.</h1>
    <p class="sub">When a new page matches loose links on your bar, Bookmark Pilot offers to group them. You pick the links, name the folder, and can undo all of it.</p>
    <div class="cards">
      <div class="card"><strong>Understands cryptic folder names</strong><span>Matches against the links already inside each folder, not just folder titles.</span></div>
      <div class="card"><strong>You choose what moves</strong><span>Every link starts unchecked, and you can rename the folder before anything is created.</span></div>
      <div class="card"><strong>Undo puts it all back</strong><span>Returns each link to its original spot and removes the new folder, unless you have changed it since.</span></div>
    </div>
  </div>
  ${sceneScript('cluster')}
</body></html>`;
}

function sceneSettings() {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><style>
* { box-sizing: border-box; }
html, body { margin: 0; }
body {
  inline-size: 1280px; block-size: 800px; overflow: hidden;
  background: linear-gradient(135deg, #f4f7ff 0%, #f7f4ff 50%, #fff6f2 100%);
  display: grid; grid-template-columns: 1fr 720px; align-items: center; gap: 48px;
  padding: 40px 56px; font-family: ${FONT_STACK}; color-scheme: light;
}
.left { display: flex; flex-direction: column; gap: 22px; }
.eyebrow { align-self: flex-start; padding: 7px 14px; border-radius: 999px; background: #ecfdf3; border: 1px solid #b7e4c7;
  font-size: 14px; font-weight: 700; color: #147a3e; }
h1 { margin: 0; font-size: 42px; line-height: 1.1; letter-spacing: -0.03em; color: #14171f; font-weight: 800; }
.sub { margin: 0; font-size: 18px; line-height: 1.5; color: #464e5f; }
.checks { display: flex; flex-direction: column; gap: 10px; }
.check { background: #fff; border: 1px solid #e2e5ee; border-radius: 12px; padding: 12px 16px; font-size: 15px; color: #1f2430;
  box-shadow: 0 4px 14px rgba(15, 23, 42, 0.04); }
.frame { inline-size: 720px; border-radius: 16px; overflow: hidden; background: #fff; border: 1px solid #d5dae5;
  box-shadow: 0 24px 64px rgba(17, 24, 39, 0.16); }
iframe { display: block; border: 0; inline-size: 720px; block-size: 712px; }
</style></head><body>
  <div class="left">
    <div class="eyebrow">No developer servers · No telemetry</div>
    <h1>Private by design. Local AI only if you want it.</h1>
    <p class="sub">Works right away with zero host permissions at install. Want smarter sorting? Opt in to your own local Ollama, LM Studio, or llama.cpp server.</p>
    <div class="checks">
      <div class="check">✓ No external internet permissions</div>
      <div class="check">✓ Localhost access is opt-in and revocable</div>
      <div class="check">✓ See exactly what is sent before you enable it</div>
    </div>
  </div>
  <div class="frame"><iframe id="ui" src="/capture/options.html?scenario=settings" title="Bookmark Pilot settings"></iframe></div>
  ${sceneScript('settings')}
</body></html>`;
}

function scenePromo() {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><style>
* { box-sizing: border-box; }
html, body { margin: 0; }
body {
  inline-size: 440px; block-size: 280px; overflow: hidden; font-family: ${FONT_STACK};
  background: linear-gradient(135deg, #161822 0%, #241936 60%, #3a1922 100%); color: #fff;
  padding: 24px 26px; display: flex; flex-direction: column; justify-content: space-between;
}
.top { display: flex; align-items: center; gap: 12px; }
.top img { border-radius: 10px; box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35); }
.brand { font-size: 20px; font-weight: 800; letter-spacing: -0.02em; }
.tag { font-size: 11.5px; color: #ffc8b8; font-weight: 600; }
h1 { margin: 10px 0 6px; font-size: 25px; line-height: 1.15; letter-spacing: -0.025em; font-weight: 800; }
.chips { display: flex; flex-direction: column; gap: 7px; }
.chip { display: flex; align-items: center; justify-content: space-between; padding: 8px 12px; border-radius: 9px;
  background: rgba(255, 255, 255, 0.09); border: 1px solid rgba(255, 255, 255, 0.16); font-size: 12.5px; }
.chip.active { background: rgba(255, 107, 74, 0.22); border-color: #ff6b4a; }
.chip strong { font-weight: 700; }
.chip span { color: #ffd4c9; font-weight: 700; font-size: 12px; }
</style></head><body>
  <div class="top">
    <img src="data:image/png;base64,${ICON_128_B64}" width="42" height="42" alt="">
    <div><div class="brand">Bookmark Pilot</div><div class="tag">Private Browser Bookmarks</div></div>
  </div>
  <h1>Save to the right folder in one tap.</h1>
  <div class="chips">
    <div class="chip active"><strong>1 · Dev / Rust</strong><span>94% match</span></div>
    <div class="chip"><strong>2 · Recipes / Baking</strong><span>87% match</span></div>
  </div>
  <script>document.fonts.ready.then(() => { window.__sceneReady = true; });</script>
</body></html>`;
}

const TARGETS = [
  { file: 'screenshot-1-suggestions-1280x800.png', scene: 'suggestions', w: 1280, h: 800, colorScheme: 'light' },
  { file: 'screenshot-2-cluster-new-folder-1280x800.png', scene: 'cluster', w: 1280, h: 800, colorScheme: 'dark' },
  { file: 'screenshot-3-settings-1280x800.png', scene: 'settings', w: 1280, h: 800, colorScheme: 'light' },
  { file: 'promo-small-440x280.png', scene: 'promo', w: 440, h: 280, colorScheme: 'dark' }
];
const SCENE_HTML = { suggestions: sceneSuggestions, cluster: sceneCluster, settings: sceneSettings, promo: scenePromo };

// ---------------------------------------------------------------------------------------------
// Local server: real extension files + capture wrappers that inject the chrome.* stub first.
// ---------------------------------------------------------------------------------------------
const MIME = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.png': 'image/png', '.svg': 'image/svg+xml' };

function captureWrapper(pageRelPath, scenarioKey) {
  const html = fs.readFileSync(path.join(PROJECT_ROOT, pageRelPath), 'utf8');
  const dir = `/${path.posix.dirname(pageRelPath)}/`;
  const injected = `<base href="${dir}">\n  <script src="/capture/stub.js?scenario=${scenarioKey}"></script>`;
  if (!/<head>/i.test(html)) throw new Error(`${pageRelPath} has no <head>`);
  return html.replace(/<head>/i, `<head>\n  ${injected}`);
}

function startServer() {
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const send = (status, type, body) => {
        res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
        res.end(body);
      };
      const scenarioKey = url.searchParams.get('scenario') || '';
      if (url.pathname === '/capture/stub.js') {
        const sc = SCENARIOS[scenarioKey];
        if (!sc) return send(404, 'text/plain', 'unknown scenario');
        return send(200, MIME['.js'], `(${installChromeStub.toString()})(${JSON.stringify(sc)});`);
      }
      if (url.pathname === '/capture/popup.html') return send(200, MIME['.html'], captureWrapper('src/popup/popup.html', scenarioKey));
      if (url.pathname === '/capture/options.html') return send(200, MIME['.html'], captureWrapper('src/options/options.html', scenarioKey));
      const sceneMatch = url.pathname.match(/^\/scene\/([a-z]+)\.html$/);
      if (sceneMatch && SCENE_HTML[sceneMatch[1]]) return send(200, MIME['.html'], SCENE_HTML[sceneMatch[1]]());

      // Static files: only the shipped extension directories.
      const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      const full = path.resolve(PROJECT_ROOT, rel);
      const allowed = ['src', 'icons'].some((d) => full.startsWith(path.join(PROJECT_ROOT, d) + path.sep));
      if (!allowed || !fs.existsSync(full) || !fs.statSync(full).isFile()) return send(404, 'text/plain', 'not found');
      return send(200, MIME[path.extname(full)] || 'application/octet-stream', fs.readFileSync(full));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(String(err));
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// ---------------------------------------------------------------------------------------------
// Headless browser via the DevTools protocol.
// ---------------------------------------------------------------------------------------------
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(String(evt.data));
      const waiter = msg.id && this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
      else waiter.resolve(msg.result);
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
  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

async function launchBrowser(userDataDir) {
  const bin = BROWSER_CANDIDATES.find((p) => fs.existsSync(p));
  if (!bin) throw new Error('No Brave/Chrome/Chromium found. Set BRAVE_BIN or CHROME_BIN.');
  const proc = spawn(
    bin,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-sync',
      '--force-color-profile=srgb',
      'about:blank'
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString(); });
  const started = Date.now();
  while (Date.now() - started < 20000) {
    const m = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
    if (m) return { proc, bin, wsUrl: m[1] };
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill('SIGTERM');
  throw new Error('Browser did not expose a DevTools endpoint within 20s.');
}

async function captureScene(cdp, baseUrl, target, outPath) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  try {
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: target.w, height: target.h, deviceScaleFactor: CAPTURE_SCALE, mobile: false
    }, sessionId);
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: target.colorScheme }]
    }, sessionId);
    await cdp.send('Page.navigate', { url: `${baseUrl}/scene/${target.scene}.html` }, sessionId);

    const started = Date.now();
    for (;;) {
      const { result } = await cdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify({ ready: window.__sceneReady === true, error: window.__sceneError || null, popupHeight: window.__popupContentHeight || 0 })',
        returnByValue: true
      }, sessionId);
      const state = JSON.parse(result.value || '{}');
      if (state.error) throw new Error(`${target.file}: ${state.error}`);
      if (state.ready) {
        target.popupHeight = state.popupHeight;
        break;
      }
      if (Date.now() - started > 20000) throw new Error(`${target.file}: scene never became ready`);
      await new Promise((r) => setTimeout(r, 100));
    }

    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, sessionId);
    const rawPath = `${outPath}.2x.png`;
    fs.writeFileSync(rawPath, Buffer.from(data, 'base64'));
    execFileSync('sips', ['-z', String(target.h), String(target.w), rawPath, '--out', outPath], { stdio: 'pipe' });
    fs.rmSync(rawPath, { force: true });
  } finally {
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

function pngSize(file) {
  const buf = fs.readFileSync(file);
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-store-assets-'));
  const server = await startServer();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let browser = null;
  let cdp = null;
  try {
    browser = await launchBrowser(userDataDir);
    console.log(`Rendering with ${path.basename(browser.bin)} (headless) from ${baseUrl}`);
    cdp = await Cdp.connect(browser.wsUrl);
    for (const target of TARGETS) {
      const outPath = path.join(OUT_DIR, target.file);
      await captureScene(cdp, baseUrl, target, outPath);
      const { w, h } = pngSize(outPath);
      if (w !== target.w || h !== target.h) throw new Error(`${target.file} is ${w}x${h}, expected ${target.w}x${target.h}`);
      const note = target.popupHeight
        ? ` · popup content ${target.popupHeight}px${target.popupHeight > POPUP_MAX_HEIGHT ? ' (scrolls at the 600px cap)' : ''}`
        : '';
      console.log(`  ✓ ${target.file} (${w}x${h})${note}`);
    }
  } finally {
    if (cdp) {
      await cdp.send('Browser.close').catch(() => {});
      cdp.close();
    }
    if (browser) {
      await Promise.race([
        new Promise((r) => browser.proc.once('exit', r)),
        new Promise((r) => setTimeout(r, 5000))
      ]);
      if (browser.proc.exitCode === null) browser.proc.kill('SIGTERM');
    }
    server.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`Store asset generation failed: ${err?.stack || err}`);
  process.exitCode = 1;
});
