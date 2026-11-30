/**
 * Loads the real background service worker (src/background/service-worker.js) against a fake
 * `chrome` object that records every listener it registers, so tests can drive its events
 * (context-menu clicks, ports, messages, storage changes) and observe the effects.
 * Each call imports a fresh module instance, so in-flight state never leaks between tests.
 */
const SW_URL = new URL('../../src/background/service-worker.js', import.meta.url).href;
export const EXTENSION_ID = 'swtestextensionidabcdefghijklmnop';
export const extensionUrl = (p) => `chrome-extension://${EXTENSION_ID}/${p}`;

export async function waitFor(predicate, { timeoutMs = 2000, label = 'condition' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A fake runtime.Port as the worker sees it, plus helpers to drive and inspect it. */
export function makePort({ url, id = EXTENSION_ID, name = 'llm-refine' }) {
  const messageListeners = [];
  const port = {
    name,
    sender: { id, url },
    disconnected: false,
    received: [],
    onMessage: { addListener(fn) { messageListeners.push(fn); } },
    onDisconnect: { addListener() {} },
    postMessage(msg) { port.received.push(msg); },
    disconnect() { port.disconnected = true; },
    send(msg) { for (const fn of messageListeners) fn(msg); }
  };
  return port;
}

export async function loadServiceWorker({
  settings = {},
  granted = true,
  tabs = {},
  fetchImpl = null,
  openPopup = async () => { throw new Error('openPopup unavailable'); },
  createWindow = async () => ({ id: 99 })
} = {}) {
  const listeners = {};
  const event = (name) => ({ addListener(fn) { (listeners[name] ||= []).push(fn); } });
  const stores = { local: { bp_settings_v1: settings }, session: {} };
  const area = (name) => ({
    async get(key) {
      const s = stores[name];
      if (key == null) return { ...s };
      if (typeof key === 'string') return { [key]: s[key] };
      return Object.fromEntries([].concat(key).map((k) => [k, s[k]]));
    },
    async set(obj) { Object.assign(stores[name], obj); },
    async remove(key) { for (const k of [].concat(key)) delete stores[name][k]; }
  });
  const permissionState = { granted };
  const windowsCreated = [];

  const prev = { chrome: globalThis.chrome, fetch: globalThis.fetch };
  globalThis.chrome = {
    runtime: {
      id: EXTENSION_ID,
      getURL: extensionUrl,
      lastError: undefined,
      onInstalled: event('runtime.onInstalled'),
      onConnect: event('runtime.onConnect'),
      onMessage: event('runtime.onMessage')
    },
    storage: { local: area('local'), session: area('session'), onChanged: event('storage.onChanged') },
    permissions: {
      async contains() { return permissionState.granted; },
      onRemoved: event('permissions.onRemoved')
    },
    bookmarks: { onRemoved: event('bookmarks.onRemoved') },
    contextMenus: { onClicked: event('contextMenus.onClicked'), create() {}, async removeAll() {} },
    action: { openPopup },
    windows: {
      async create(opts) {
        windowsCreated.push(opts);
        return createWindow(opts);
      }
    },
    tabs: {
      async get(id) {
        if (!tabs[id]) throw new Error(`No tab with id: ${id}.`);
        return { ...tabs[id] };
      }
    }
  };
  if (fetchImpl) globalThis.fetch = fetchImpl;

  await import(`${SW_URL}?instance=${Date.now()}-${Math.random()}`);

  return {
    listeners,
    stores,
    permissionState,
    windowsCreated,
    /** Calls every listener registered for `name` and waits for any promises they return. */
    emit(name, ...args) {
      return Promise.all((listeners[name] || []).map((fn) => fn(...args)));
    },
    /** Delivers a runtime message and resolves with the worker's sendResponse payload. */
    sendMessage(message, sender) {
      return new Promise((resolve) => {
        for (const fn of listeners['runtime.onMessage'] || []) fn(message, sender, resolve);
      });
    },
    restore() {
      globalThis.chrome = prev.chrome;
      globalThis.fetch = prev.fetch;
    }
  };
}
