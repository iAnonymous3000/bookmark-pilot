/**
 * Persistent settings, single-host optional loopback permission helpers,
 * and cross-realm serialized/generation-guarded local learning storage.
 */

export const STORAGE_KEYS = {
  SETTINGS: 'bp_settings_v1',
  LAST_FOLDER_ID: 'bp_last_folder_id',
  FEEDBACK_BOOSTS: 'bp_feedback_boosts_v1',
  // Use order of the sites above: an increasing counter per site (never a time), for the 500-site cap.
  FEEDBACK_RECENCY: 'bp_feedback_recency_v1',
  LEARNING_GEN: 'bp_learning_gen_v1',
  REVIEW_HANDLES: 'bp_review_handles_v1',
  CLUSTER_UNDO: 'bp_cluster_undo_v1'
};

export const LOCALHOST_ORIGINS = ['http://localhost/*', 'http://127.0.0.1/*'];

export const PROVIDER_PRESETS = {
  ollama: {
    label: 'Ollama (Local server)',
    endpoint: 'http://localhost:11434',
    placeholderModel: 'llama3.2:3b'
  },
  'openai-compat': {
    label: 'LM Studio / llama.cpp (OpenAI-compatible)',
    endpoint: 'http://localhost:1234/v1',
    placeholderModel: 'local-model'
  }
};

export const DEFAULT_SETTINGS = {
  engineMode: 'local-only', // 'local-only' | 'auto'
  provider: 'ollama', // 'ollama' | 'openai-compat'
  endpoint: 'http://localhost:11434',
  model: '',
  modelSource: 'manual', // 'manual' | 'auto'
  sendExtendedContext: false,
  autoSelectHighConfidence: true,
  autoSelectThreshold: 0.72,
  suggestCleanTitle: true,
  suggestCluster: true
};

const SUPPORTED_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * Strictly validates and canonicalizes a local HTTP loopback endpoint matching
 * optional_host_permissions (`http://localhost/*` or `http://127.0.0.1/*`).
 * Rejects HTTPS, IPv6, credentials, queries, fragments, unsupported paths,
 * and `/v1` when provider is native `ollama`.
 *
 * @param {string} rawUrl
 * @param {string} [provider] - optional `'ollama' | 'openai-compat'`
 * @returns {{ ok: boolean, normalized?: string, originPattern?: string, hostname?: string, error?: string }}
 */
export function validateLocalEndpoint(rawUrl, provider) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter a local server URL such as http://localhost:11434.' };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid URL format. Example: http://localhost:11434' };
  }

  if (parsed.protocol !== 'http:') {
    return {
      ok: false,
      error: 'Only plain http:// loopback URLs are supported (e.g. http://localhost:11434).'
    };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Embedded credentials are not allowed in server URLs.' };
  }

  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'Query strings and hash fragments are not allowed in server URLs.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (!SUPPORTED_LOOPBACK_HOSTS.has(host)) {
    return {
      ok: false,
      error: 'Only http://localhost or http://127.0.0.1 endpoints are allowed.'
    };
  }

  if (parsed.port !== '') {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return {
        ok: false,
        error: 'Port must be between 1 and 65535 (e.g. http://localhost:11434).'
      };
    }
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (provider === 'ollama' && cleanPath !== '') {
    return {
      ok: false,
      error: 'Ollama uses the server root URL without /v1 (e.g. http://localhost:11434).'
    };
  }
  if (cleanPath !== '' && cleanPath !== '/v1') {
    return {
      ok: false,
      error: 'Use only the server root or /v1 base path (e.g. http://localhost:11434 or http://localhost:1234/v1).'
    };
  }

  const portPart = parsed.port ? `:${parsed.port}` : '';
  const normalized = `http://${host}${portPart}${cleanPath}`;
  const originPattern = `http://${host}/*`;

  return { ok: true, normalized, originPattern, hostname: host };
}

export function getOriginsForEndpoint(endpoint) {
  if (endpoint) {
    const check = validateLocalEndpoint(endpoint);
    if (check.ok && check.originPattern) {
      return [check.originPattern];
    }
  }
  return [...LOCALHOST_ORIGINS];
}

export async function hasLocalhostPermission(endpoint) {
  if (!globalThis.chrome?.permissions?.contains) return true;
  const origins = getOriginsForEndpoint(endpoint);
  try {
    return await chrome.permissions.contains({ origins });
  } catch {
    return false;
  }
}

export async function getGrantedLoopbackOrigins() {
  if (!globalThis.chrome?.permissions?.contains) return [];
  const granted = [];
  for (const origin of LOCALHOST_ORIGINS) {
    try {
      if (await chrome.permissions.contains({ origins: [origin] })) {
        granted.push(origin);
      }
    } catch {
      // Ignore individual check errors
    }
  }
  return granted;
}

/**
 * Requests optional host permission ONLY for the configured loopback hostname.
 * MUST be called directly inside a user gesture with zero preceding await.
 */
export function requestLocalhostPermission(endpoint) {
  if (!globalThis.chrome?.permissions?.request) {
    return Promise.resolve(true);
  }
  const check = validateLocalEndpoint(endpoint);
  if (!check.ok || !check.originPattern) {
    return Promise.resolve(false);
  }
  return chrome.permissions.request({ origins: [check.originPattern] });
}

/**
 * Revokes all granted loopback host permissions and reports actual remaining origins.
 * @returns {Promise<{ ok: boolean, remaining: string[] }>}
 */
export async function revokeLocalhostPermission() {
  if (!globalThis.chrome?.permissions?.remove) {
    return { ok: false, remaining: [] };
  }
  const granted = await getGrantedLoopbackOrigins();
  if (granted.length === 0) {
    return { ok: true, remaining: [] };
  }
  try {
    const removed = await chrome.permissions.remove({ origins: granted });
    const remaining = await getGrantedLoopbackOrigins();
    return { ok: Boolean(removed) && remaining.length === 0, remaining };
  } catch {
    const remaining = await getGrantedLoopbackOrigins();
    return { ok: false, remaining };
  }
}

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeSettingsObject(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const provider = src.provider === 'openai-compat' ? 'openai-compat' : 'ollama';
  const engineMode = src.engineMode === 'auto' ? 'auto' : 'local-only';
  const modelSource = src.modelSource === 'auto' ? 'auto' : 'manual';
  const endpointRaw = typeof src.endpoint === 'string' ? src.endpoint.trim() : '';
  const endpointCheck = validateLocalEndpoint(endpointRaw, provider);
  const endpoint = endpointCheck.ok
    ? endpointCheck.normalized
    : PROVIDER_PRESETS[provider].endpoint;
  const threshold =
    typeof src.autoSelectThreshold === 'number' && Number.isFinite(src.autoSelectThreshold)
      ? Math.max(0.5, Math.min(0.95, src.autoSelectThreshold))
      : DEFAULT_SETTINGS.autoSelectThreshold;

  return {
    engineMode,
    provider,
    endpoint,
    model: typeof src.model === 'string' ? src.model.trim().slice(0, 120) : DEFAULT_SETTINGS.model,
    modelSource,
    sendExtendedContext:
      typeof src.sendExtendedContext === 'boolean'
        ? src.sendExtendedContext
        : DEFAULT_SETTINGS.sendExtendedContext,
    autoSelectHighConfidence:
      typeof src.autoSelectHighConfidence === 'boolean'
        ? src.autoSelectHighConfidence
        : DEFAULT_SETTINGS.autoSelectHighConfidence,
    autoSelectThreshold: threshold,
    suggestCleanTitle:
      typeof src.suggestCleanTitle === 'boolean'
        ? src.suggestCleanTitle
        : DEFAULT_SETTINGS.suggestCleanTitle,
    suggestCluster:
      typeof src.suggestCluster === 'boolean'
        ? src.suggestCluster
        : DEFAULT_SETTINGS.suggestCluster
  };
}

let fallbackSettingsQueue = Promise.resolve();

function withSettingsLock(fn) {
  if (globalThis.navigator?.locks?.request) {
    return navigator.locks.request('bookmark-pilot-settings-storage', async () => await fn());
  }
  const prev = fallbackSettingsQueue;
  const run = (async () => {
    try {
      await prev;
    } catch {
      // Ignore prior failure
    }
    return await fn();
  })();
  fallbackSettingsQueue = run;
  return run;
}

export async function loadSettings() {
  if (!globalThis.chrome?.storage?.local) {
    return { ...DEFAULT_SETTINGS };
  }
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
    return sanitizeSettingsObject(stored?.[STORAGE_KEYS.SETTINGS]);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(next) {
  return withSettingsLock(async () => {
    const current = await loadSettings();
    const patch = next && typeof next === 'object' && !Array.isArray(next) ? next : {};
    const merged = sanitizeSettingsObject({ ...current, ...patch });
    if (globalThis.chrome?.storage?.local) {
      await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: merged });
    }
    return merged;
  });
}

// Cross-realm mutual exclusion via Web Locks API (shared across popup, options, and service worker),
// paired with an in-realm async queue fallback for non-DOM test environments.
let fallbackQueue = Promise.resolve();

function withLearningLock(fn) {
  if (globalThis.navigator?.locks?.request) {
    return navigator.locks.request('bookmark-pilot-learning-storage', async () => await fn());
  }
  const prev = fallbackQueue;
  const run = (async () => {
    try {
      await prev;
    } catch {
      // Ignore prior failure
    }
    return await fn();
  })();
  fallbackQueue = run;
  return run;
}

function sanitizeBoostsMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [host, folderMap] of Object.entries(raw)) {
    if (!host || FORBIDDEN_OBJECT_KEYS.has(host)) continue;
    if (!folderMap || typeof folderMap !== 'object' || Array.isArray(folderMap)) continue;
    const cleanFolders = {};
    for (const [fid, count] of Object.entries(folderMap)) {
      if (!fid || FORBIDDEN_OBJECT_KEYS.has(fid)) continue;
      const n = Number(count);
      if (Number.isFinite(n) && n > 0) {
        cleanFolders[fid] = Math.min(20, Math.floor(n));
      }
    }
    if (Object.keys(cleanFolders).length > 0) {
      out[host] = cleanFolders;
    }
  }
  return out;
}

const MAX_FEEDBACK_SITES = 500;

/** { seq, hosts: { [host]: n } } where a larger n means more recently used. */
function sanitizeRecency(raw) {
  const out = { seq: 0, hosts: {} };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const seq = Number(raw.seq);
  out.seq = Number.isSafeInteger(seq) && seq > 0 ? seq : 0;
  if (raw.hosts && typeof raw.hosts === 'object' && !Array.isArray(raw.hosts)) {
    for (const [host, n] of Object.entries(raw.hosts)) {
      const v = Number(n);
      if (!host || FORBIDDEN_OBJECT_KEYS.has(host) || !Number.isSafeInteger(v) || v <= 0) continue;
      out.hosts[host] = v;
      if (v > out.seq) out.seq = v;
    }
  }
  return out;
}

/**
 * Least recently used site first. Browser storage returns object keys sorted, not in insertion
 * order, so recency must be stored explicitly. Sites with no recorded use (saved by older
 * versions) count as oldest, in alphabetical order.
 */
function leastRecentlyUsedHost(hosts, recency) {
  let victim = null;
  let victimRank = Infinity;
  for (const host of hosts) {
    const rank = recency.hosts[host] || 0;
    if (rank < victimRank || (rank === victimRank && host < victim)) {
      victim = host;
      victimRank = rank;
    }
  }
  return victim;
}

export async function loadFeedbackBoosts() {
  if (!globalThis.chrome?.storage?.local) return {};
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEYS.FEEDBACK_BOOSTS);
    return sanitizeBoostsMap(stored?.[STORAGE_KEYS.FEEDBACK_BOOSTS]);
  } catch {
    return {};
  }
}

/**
 * Records a deliberate, non-private user folder choice for a hostname.
 * Serialized cross-realm via Web Locks so concurrent documents never lose updates
 * or resurrect data after clearLocalLearningData().
 */
export async function recordFeedbackBoost(hostname, folderId, opts = {}) {
  if (opts.incognito) return;
  if (!hostname || !folderId || !globalThis.chrome?.storage?.local) return;

  return withLearningLock(async () => {
    try {
      const key = String(hostname).toLowerCase().replace(/^www\./, '');
      const fid = String(folderId);
      if (!key || FORBIDDEN_OBJECT_KEYS.has(key) || !fid || FORBIDDEN_OBJECT_KEYS.has(fid)) {
        return;
      }
      const snap = await chrome.storage.local.get([
        STORAGE_KEYS.FEEDBACK_BOOSTS,
        STORAGE_KEYS.FEEDBACK_RECENCY,
        STORAGE_KEYS.LEARNING_GEN
      ]);
      const startGen = Number(snap?.[STORAGE_KEYS.LEARNING_GEN] || 0);
      const boosts = sanitizeBoostsMap(snap?.[STORAGE_KEYS.FEEDBACK_BOOSTS]);
      const recency = sanitizeRecency(snap?.[STORAGE_KEYS.FEEDBACK_RECENCY]);
      const domainMap = Object.hasOwn(boosts, key) ? { ...boosts[key] } : {};
      domainMap[fid] = Math.min((domainMap[fid] || 0) + 1, 20);
      boosts[key] = domainMap;
      recency.seq += 1;
      recency.hosts[key] = recency.seq;

      // Over the cap, evict the least recently used sites (never the one just used).
      let hosts = Object.keys(boosts);
      while (hosts.length > MAX_FEEDBACK_SITES) {
        const victim = leastRecentlyUsedHost(hosts.filter((h) => h !== key), recency);
        if (!victim) break;
        delete boosts[victim];
        hosts = Object.keys(boosts);
      }
      // Keep the recency map in step with the sites that remain.
      for (const host of Object.keys(recency.hosts)) {
        if (!Object.hasOwn(boosts, host)) delete recency.hosts[host];
      }

      const check = await chrome.storage.local.get(STORAGE_KEYS.LEARNING_GEN);
      if (Number(check?.[STORAGE_KEYS.LEARNING_GEN] || 0) !== startGen) {
        return;
      }

      await chrome.storage.local.set({
        [STORAGE_KEYS.FEEDBACK_BOOSTS]: boosts,
        [STORAGE_KEYS.FEEDBACK_RECENCY]: recency
      });
    } catch {
      // Best-effort only
    }
  });
}

export async function recordLastFolder(folderId, opts = {}) {
  if (opts.incognito) return;
  if (!folderId || !globalThis.chrome?.storage?.local) return;

  return withLearningLock(async () => {
    try {
      await chrome.storage.local.set({ [STORAGE_KEYS.LAST_FOLDER_ID]: String(folderId) });
    } catch {
      // Best-effort only
    }
  });
}

/**
 * Atomically clears all locally learned data under the cross-realm Web Lock and bumps generation.
 */
export async function clearLocalLearningData() {
  if (!globalThis.chrome?.storage?.local) return;
  return withLearningLock(async () => {
    const snap = await chrome.storage.local.get(STORAGE_KEYS.LEARNING_GEN);
    const nextGen = Number(snap?.[STORAGE_KEYS.LEARNING_GEN] || 0) + 1;
    await chrome.storage.local.set({
      [STORAGE_KEYS.LEARNING_GEN]: nextGen,
      [STORAGE_KEYS.FEEDBACK_BOOSTS]: {}
    });
    await chrome.storage.local.remove([STORAGE_KEYS.LAST_FOLDER_ID, STORAGE_KEYS.FEEDBACK_RECENCY]);
  });
}

export async function pruneRemovedFolderIds(removedFolderIds) {
  if (!removedFolderIds || removedFolderIds.size === 0 || !globalThis.chrome?.storage?.local) {
    return;
  }

  return withLearningLock(async () => {
    try {
      const snap = await chrome.storage.local.get([
        STORAGE_KEYS.FEEDBACK_BOOSTS,
        STORAGE_KEYS.LAST_FOLDER_ID,
        STORAGE_KEYS.LEARNING_GEN
      ]);
      const startGen = Number(snap?.[STORAGE_KEYS.LEARNING_GEN] || 0);
      const boosts = sanitizeBoostsMap(snap?.[STORAGE_KEYS.FEEDBACK_BOOSTS]);

      let changed = false;
      for (const [host, folderMap] of Object.entries(boosts)) {
        const nextMap = { ...folderMap };
        let hostChanged = false;
        for (const folderId of Object.keys(nextMap)) {
          if (removedFolderIds.has(folderId)) {
            delete nextMap[folderId];
            hostChanged = true;
            changed = true;
          }
        }
        if (hostChanged) {
          if (Object.keys(nextMap).length === 0) {
            delete boosts[host];
          } else {
            boosts[host] = nextMap;
          }
        }
      }

      const check = await chrome.storage.local.get(STORAGE_KEYS.LEARNING_GEN);
      if (Number(check?.[STORAGE_KEYS.LEARNING_GEN] || 0) !== startGen) {
        return;
      }

      const lastId = snap?.[STORAGE_KEYS.LAST_FOLDER_ID];
      if (lastId && removedFolderIds.has(String(lastId))) {
        await chrome.storage.local.remove(STORAGE_KEYS.LAST_FOLDER_ID);
      }
      if (changed) {
        await chrome.storage.local.set({ [STORAGE_KEYS.FEEDBACK_BOOSTS]: boosts });
      }
    } catch {
      // Non-fatal
    }
  });
}

export async function getLocalLearningStats() {
  const boosts = await loadFeedbackBoosts();
  return {
    learnedDomainCount: Object.keys(boosts).length
  };
}
