/**
 * A chrome.storage area that behaves like the real one where it matters for correctness:
 * values are stored and returned as JSON copies (never shared references), and object keys come
 * back SORTED, not in insertion order. Brave/Chrome keep storage in sorted dictionaries, so code
 * that relies on JavaScript key insertion order (e.g. for "least recently used") passes with a
 * naive fake and fails in the browser. The external pre-ship review caught exactly that.
 */
export function storageClone(value) {
  const sortDeep = (v) => {
    if (Array.isArray(v)) return v.map(sortDeep);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])]));
    }
    return v;
  };
  return value === undefined ? undefined : sortDeep(JSON.parse(JSON.stringify(value)));
}

/**
 * @param {object} backing plain object holding the stored values (tests may read or seed it)
 * @param {{ delayMs?: number }} [opts]
 */
export function createStorageArea(backing = {}, { delayMs = 0 } = {}) {
  const wait = () => (delayMs ? new Promise((r) => setTimeout(r, delayMs)) : Promise.resolve());
  return {
    async get(keys) {
      await wait();
      const pick = (k) => (Object.hasOwn(backing, k) ? { [k]: storageClone(backing[k]) } : {});
      if (keys === null || keys === undefined) return storageClone(backing) || {};
      if (typeof keys === 'string') return pick(keys);
      if (Array.isArray(keys)) return Object.assign({}, ...keys.map(pick));
      // Object form: keys with defaults.
      return Object.fromEntries(
        Object.entries(keys).map(([k, dflt]) => [k, Object.hasOwn(backing, k) ? storageClone(backing[k]) : dflt])
      );
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) backing[k] = storageClone(v);
    },
    async remove(keys) {
      for (const k of [].concat(keys)) delete backing[k];
    },
    async clear() {
      for (const k of Object.keys(backing)) delete backing[k];
    }
  };
}
