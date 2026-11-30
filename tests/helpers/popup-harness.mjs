/**
 * Minimal popup test harness: a fake DOM built from popup.html ids, an ordered fake bookmark
 * model that mirrors chrome.bookmarks index semantics, and shared session storage so several
 * popup instances (fresh module imports) can act on the same browser state.
 * Uses Node's real `navigator.locks`, the same Web Locks API the extension uses in production.
 */
import fs from 'node:fs';
import path from 'node:path';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..', '..');
const POPUP_HTML = fs.readFileSync(path.join(PROJECT_ROOT, 'src/popup/popup.html'), 'utf8');
const POPUP_MODULE_URL = new URL('../../src/popup/popup.js', import.meta.url).href;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(predicate, { timeoutMs = 2000, intervalMs = 5, label = 'condition' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/**
 * Ordered bookmark model. `spec` is the bookmarks-bar children:
 * `{ id, title, url }` for bookmarks or `{ id, title, children: [...] }` for folders.
 */
export function createBookmarkModel(barChildren, { otherChildren = [] } = {}) {
  const nodes = new Map();
  let nextId = 5000;
  const log = [];

  function add(spec, parentId) {
    const node = { id: String(spec.id), parentId: String(parentId), title: spec.title || '' };
    if (spec.url) node.url = spec.url;
    else node.children = [];
    nodes.set(node.id, node);
    if (parentId !== null) nodes.get(String(parentId)).children.push(node.id);
    for (const child of spec.children || []) add(child, node.id);
    return node;
  }
  nodes.set('0', { id: '0', parentId: undefined, title: '', children: [] });
  add({ id: '1', title: 'Bookmarks bar', children: barChildren }, '0');
  nodes.get('1').folderType = 'bookmarks-bar';
  add({ id: '2', title: 'Other bookmarks', children: otherChildren }, '0');
  nodes.get('2').folderType = 'other';

  const indexOf = (node) => nodes.get(node.parentId)?.children.indexOf(node.id) ?? 0;
  const view = (node) => {
    const out = { id: node.id, parentId: node.parentId, index: indexOf(node), title: node.title };
    if (node.url) out.url = node.url;
    if (node.folderType) out.folderType = node.folderType;
    return out;
  };
  const tree = (node) => {
    const out = view(node);
    if (node.id === '0') delete out.parentId;
    if (node.children) out.children = node.children.map((id) => tree(nodes.get(id)));
    return out;
  };
  const insert = (parent, id, index) => {
    if (index === undefined) parent.children.push(id);
    else {
      if (!Number.isInteger(index) || index < 0 || index > parent.children.length) {
        throw new Error('Index out of bounds.');
      }
      parent.children.splice(index, 0, id);
    }
  };

  const api = {
    async getTree() { return [tree(nodes.get('0'))]; },
    async get(id) {
      const node = nodes.get(String(id));
      if (!node) throw new Error("Can't find bookmark for id.");
      return [view(node)];
    },
    async getChildren(id) {
      const node = nodes.get(String(id));
      if (!node || !node.children) throw new Error("Can't find parent bookmark for id.");
      return node.children.map((cid) => view(nodes.get(cid)));
    },
    async create({ parentId, title, url, index }) {
      const parent = nodes.get(String(parentId));
      const node = { id: String(++nextId), parentId: String(parentId), title: title || '' };
      if (url) node.url = url;
      else node.children = [];
      insert(parent, node.id, index);
      nodes.set(node.id, node);
      log.push({ op: 'create', id: node.id, parentId: node.parentId, url, title });
      return view(node);
    },
    async move(id, { parentId, index }) {
      const node = nodes.get(String(id));
      if (!node) throw new Error("Can't find bookmark for id.");
      const from = nodes.get(node.parentId);
      from.children.splice(from.children.indexOf(node.id), 1);
      const to = nodes.get(String(parentId));
      insert(to, node.id, index);
      node.parentId = String(parentId);
      log.push({ op: 'move', id: node.id, parentId: node.parentId, index });
      return view(node);
    },
    async update(id, changes) {
      const node = nodes.get(String(id));
      Object.assign(node, changes);
      return view(node);
    },
    async remove(id) {
      const node = nodes.get(String(id));
      if (!node) throw new Error("Can't find bookmark for id.");
      if (node.children && node.children.length > 0) throw new Error("Can't remove non-empty folder.");
      const parent = nodes.get(node.parentId);
      parent.children.splice(parent.children.indexOf(node.id), 1);
      nodes.delete(node.id);
      log.push({ op: 'remove', id: node.id });
    }
  };

  return {
    api,
    log,
    nodes,
    childTitles(id) {
      return (nodes.get(String(id))?.children || []).map((cid) => nodes.get(cid).title);
    },
    findByTitle(title) {
      return [...nodes.values()].find((n) => n.title === title) || null;
    },
    findByUrl(url) {
      return [...nodes.values()].find((n) => n.url === url) || null;
    }
  };
}

function createFakeDom() {
  const byId = new Map();
  const make = (id, tag, type = '') => {
    const children = [];
    const attrs = new Map();
    const listeners = new Map();
    const elObj = {
      id,
      tagName: tag.toUpperCase(),
      type,
      value: '',
      hidden: false,
      disabled: false,
      checked: false,
      textContent: '',
      className: '',
      dataset: {},
      htmlFor: '',
      parent: null,
      children,
      classList: { add() {}, remove() {}, toggle() {} },
      get childElementCount() { return children.length; },
      appendChild(c) { c.parent = elObj; children.push(c); return c; },
      remove() {
        if (!elObj.parent) return;
        const i = elObj.parent.children.indexOf(elObj);
        if (i >= 0) elObj.parent.children.splice(i, 1);
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      removeAttribute(k) { attrs.delete(k); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      descendants() { return children.flatMap((c) => [c, ...c.descendants()]); },
      querySelectorAll(sel) {
        return elObj.descendants().filter((n) => {
          if (sel.startsWith('.')) return (n.className || '').split(/\s+/).includes(sel.slice(1));
          if (sel.startsWith('input[type="checkbox"]')) {
            return n.tagName === 'INPUT' && n.type === 'checkbox' && (!sel.includes(':checked') || n.checked);
          }
          const m = sel.match(/\[data-late-kind="(.+)"\]/);
          return m ? n.dataset.lateKind === m[1] : false;
        });
      },
      querySelector(sel) {
        return elObj.querySelectorAll(sel)[0] || (sel === '.clean-title-tag' ? make('', 'span') : null);
      },
      contains() { return false; },
      focus() { globalThis.document.activeElement = elObj; },
      addEventListener(evt, fn) {
        if (!listeners.has(evt)) listeners.set(evt, []);
        listeners.get(evt).push(fn);
      },
      async dispatch(evt) {
        const event = { preventDefault() { event.defaultPrevented = true; }, defaultPrevented: false, ...evt };
        await Promise.all((listeners.get(evt.type) || []).map((fn) => fn(event)));
        return event;
      },
      requestSubmit() { return byId.get('bookmark-form').dispatch({ type: 'submit' }); },
      click() { return elObj.disabled ? null : elObj.dispatch({ type: 'click' }); }
    };
    return elObj;
  };

  for (const m of POPUP_HTML.matchAll(/<([a-z0-9-]+)\b([^>]*)>/gi)) {
    const idMatch = m[2].match(/\bid\s*=\s*["']([^"']+)["']/i);
    if (!idMatch) continue;
    const typeMatch = m[2].match(/\btype\s*=\s*["']([^"']+)["']/i);
    const node = make(idMatch[1], m[1], (typeMatch?.[1] || (m[1] === 'button' ? 'submit' : '')).toLowerCase());
    node.hidden = /\shidden(?=[\s>]|$)/.test(` ${m[2]} `);
    byId.set(idMatch[1], node);
  }
  return { byId, make };
}

/**
 * Opens one popup instance. `tab` is the live tab (mutable via `tabState.current`),
 * `domUrl` is what the in-page `location.href` reports (defaults to the tab URL).
 */
export async function openPopup({
  model,
  session,
  tabState,
  domSignals = {},
  sessionDelayMs = 0,
  localStore = {},
  permissionsGranted = false,
  llmResponse = null,
  search = ''
}) {
  const { byId, make } = createFakeDom();
  const docListeners = [];
  const prev = { document: globalThis.document, window: globalThis.window, chrome: globalThis.chrome };

  globalThis.document = {
    activeElement: null,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => make('', tag),
    addEventListener: (evt, fn) => { if (evt === 'DOMContentLoaded') docListeners.push(fn); }
  };
  // No location.reload: an in-place Refresh must never need it (it would lose a single-use token).
  globalThis.window = { location: { search }, addEventListener() {}, close() {} };
  // Fake service-worker port: answers a REFINE_WITH_LLM request with `llmResponse`.
  const connect = () => {
    if (!llmResponse) throw new Error('no port in tests');
    const messageListeners = [];
    return {
      onMessage: { addListener(fn) { messageListeners.push(fn); } },
      onDisconnect: { addListener() {} },
      postMessage() {
        setTimeout(() => { for (const fn of messageListeners) fn(llmResponse); }, 0);
      },
      disconnect() {}
    };
  };

  globalThis.chrome = {
    runtime: { id: 'test-extension', openOptionsPage() {}, connect },
    tabs: {
      async query() { return [{ ...tabState.current }]; },
      async get(id) { return { ...tabState.current, id }; }
    },
    scripting: {
      async executeScript() {
        const current = tabState.current;
        return [{
          result: {
            capturedUrl: current.domUrl ?? current.url,
            contentType: 'text/html',
            isPdfWrapper: false,
            title: current.title,
            description: '',
            keywords: '',
            siteName: '',
            headings: [],
            snippet: '',
            ...domSignals
          }
        }];
      }
    },
    bookmarks: model.api,
    storage: {
      local: {
        async get(key) {
          if (typeof key === 'string') return { [key]: localStore[key] };
          if (Array.isArray(key)) return Object.fromEntries(key.map((k) => [k, localStore[k]]));
          return { ...localStore };
        },
        async set(obj) { Object.assign(localStore, obj); },
        async remove(key) { for (const k of [].concat(key)) delete localStore[k]; }
      },
      session: {
        async get(key) {
          if (sessionDelayMs) await sleep(sessionDelayMs);
          return typeof key === 'string' ? { [key]: session[key] } : { ...session };
        },
        async set(obj) { Object.assign(session, obj); }
      }
    },
    permissions: { async contains() { return permissionsGranted; } }
  };

  await import(`${POPUP_MODULE_URL}?instance=${Date.now()}-${Math.random()}`);
  const loaded = Promise.all(docListeners.map((fn) => fn()));

  return {
    el: (id) => byId.get(id),
    loaded,
    restoreGlobals() {
      globalThis.document = prev.document;
      // Save/Organize schedule `window.close()` a few hundred ms later; keep a harmless stub so a
      // timer firing after this test cannot throw an uncaught error into a later test.
      globalThis.window = prev.window ?? { location: { search: '' }, addEventListener() {}, close() {} };
      globalThis.chrome = prev.chrome;
    }
  };
}
