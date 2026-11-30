import fs from 'node:fs';
import crypto from 'node:crypto';
const ROOT = `${import.meta.dirname}/../../..`;
const html = fs.readFileSync(`${ROOT}/src/popup/popup.html`, 'utf8');

export function makeEnv({ tabs, executeScriptUrl, tree, sessionBacking = {}, sessionDelayMs = 0 }) {
  const byId = new Map();
  function mk(id, tag, type = '') {
    const children = []; const attrs = new Map(); const listeners = new Map();
    const o = {
      id, tagName: tag.toUpperCase(), type, value: '', hidden: false, disabled: false, checked: false,
      textContent: '', className: '', dataset: {}, htmlFor: '', parent: null,
      classList: { add() {}, remove() {}, toggle() {} },
      get childElementCount() { return children.length; }, children,
      appendChild(c) { c.parent = o; children.push(c); return c; },
      remove() { if (o.parent) { const i = o.parent.children.indexOf(o); if (i >= 0) o.parent.children.splice(i, 1); } },
      setAttribute(k, v) { attrs.set(k, String(v)); }, removeAttribute(k) { attrs.delete(k); }, getAttribute(k) { return attrs.get(k) ?? null; },
      _all() { const out = []; for (const c of children) { out.push(c, ...c._all()); } return out; },
      querySelectorAll(sel) {
        return o._all().filter((n) => {
          if (sel.startsWith('.')) return (n.className || '').split(' ').includes(sel.slice(1));
          if (sel.startsWith('input[type="checkbox"]')) return n.tagName === 'INPUT' && n.type === 'checkbox' && (!sel.includes(':checked') || n.checked);
          const m = sel.match(/\[data-late-kind="(.+)"\]/); if (m) return n.dataset.lateKind === m[1];
          return false;
        });
      },
      querySelector(sel) { return o.querySelectorAll(sel)[0] || (sel === '.clean-title-tag' ? mk('', 'span') : null); },
      contains() { return false; }, focus() {},
      addEventListener(e, fn) { (listeners.get(e) || listeners.set(e, []).get(e)).push(fn); },
      dispatch(e) { return Promise.all((listeners.get(e.type) || []).map((fn) => fn({ preventDefault() {}, ...e }))); },
      requestSubmit() { return byId.get('bookmark-form').dispatch({ type: 'submit' }); },
      click() { return o.disabled ? null : o.dispatch({ type: 'click' }); }
    };
    if (tag === 'input') Object.defineProperty(o, 'type', { value: type, writable: true });
    return o;
  }
  for (const m of html.matchAll(/<([a-z0-9-]+)\b([^>]*)>/gi)) {
    const idm = m[2].match(/\bid\s*=\s*["']([^"']+)["']/i); if (!idm) continue;
    const tm = m[2].match(/\btype\s*=\s*["']([^"']+)["']/i);
    const el = mk(idm[1], m[1], (tm?.[1] || (m[1] === 'button' ? 'submit' : '')).toLowerCase());
    el.hidden = /\shidden(\s|>|$)/.test(m[2] + ' ');
    byId.set(idm[1], el);
  }
  const docListeners = [];
  const created = []; const moved = [];
  const nodes = new Map();
  (function index(list, parentId) { for (const n of list) { nodes.set(String(n.id), { ...n, parentId }); if (n.children) index(n.children, String(n.id)); } })(tree, undefined);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  globalThis.document = { activeElement: null, getElementById: (id) => byId.get(id) || null, createElement: (t) => mk('', t), addEventListener: (e, fn) => e === 'DOMContentLoaded' && docListeners.push(fn) };
  globalThis.window = { location: { search: '' }, addEventListener() {}, close() {} };
  globalThis.chrome = {
    runtime: { id: 'x', openOptionsPage() {}, connect() { throw new Error('no port'); } },
    tabs: { async query() { return [{ ...tabs.current }]; }, async get(id) { return { ...tabs.current, id }; } },
    scripting: { async executeScript() { return [{ result: { capturedUrl: executeScriptUrl(), title: tabs.current.title, description: '', headings: [], snippet: '', keywords: '', siteName: '', isPdfWrapper: false } }]; } },
    bookmarks: {
      async getTree() { return tree; },
      async get(id) { const n = nodes.get(String(id)); if (!n) throw new Error('nf'); return [n]; },
      async getChildren(id) { return [...nodes.values()].filter((n) => n.parentId === String(id)); },
      async create(d) { const n = { id: `new${created.length}`, ...d }; created.push(n); nodes.set(n.id, { ...n, parentId: d.parentId }); return n; },
      async move(id, d) { moved.push({ id, ...d }); const n = nodes.get(String(id)); n.parentId = d.parentId; return n; },
      async update() {}
    },
    storage: {
      local: { async get() { return {}; }, async set() {}, async remove() {} },
      session: { async get(k) { await sleep(sessionDelayMs); return { [k]: sessionBacking[k] }; }, async set(o) { Object.assign(sessionBacking, o); } }
    },
    permissions: { async contains() { return false; } }
  };
  return { byId, docListeners, created, moved, sessionBacking, sleep };
}
export const sha32 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);
