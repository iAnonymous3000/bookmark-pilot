/**
 * Cross-realm serialized Chrome session storage helpers for Bookmark Pilot.
 *
 * Architecture guarantees:
 * - Uses the Web Locks API (`navigator.locks.request`) across all extension contexts
 *   (popups, fallback windows, options, and service worker), with an in-realm async
 *   queue fallback for Node unit tests.
 * - Cluster Undo operations are keyed by durable unique `opId` (supporting multiple
 *   concurrent/overlapping operations on the SAME URL without overwriting each other).
 * - Each active organizing operation holds a dedicated per-operation Web Lock
 *   (`bookmark-pilot-op-<opId>`) that Chromium/Brave auto-releases on close or crash.
 * - At the 20-slot cap, pruning ALWAYS prefers evicting completed/inactive operations and
 *   NEVER evicts an active in-flight organizer (rejecting new admissions if all 20 slots
 *   are actively held).
 * - Undo claims operations atomically (`claimClusterOperationsForUndo`) at their exact
 *   revision BEFORE mutating any bookmarks, preventing stale popups from reversing later
 *   manual filing decisions.
 * - Serializes destination folder lookup/creation by `(parentId, folderName)` via
 *   `withDestinationLock` so concurrent same-URL organizers never create duplicate folders
 *   or duplicate source-page bookmarks.
 */

import { STORAGE_KEYS } from './settings.js';

export const JOURNAL_TTL_MS = 30 * 60 * 1000;
export const JOURNAL_MAX_ENTRIES = 20;
export const REVIEW_TOKEN_TTL_MS = 30_000;
export const OPERATION_LEASE_MS = 60_000;

const LOCK_NAMES = {
  JOURNAL: 'bookmark-pilot-session-journal',
  REVIEW_HANDLES: 'bookmark-pilot-review-handles',
  OP_PREFIX: 'bookmark-pilot-op-',
  DEST_PREFIX: 'bookmark-pilot-dest-'
};

const fallbackQueues = new Map();
const fallbackActiveOpLocks = new Set();

function withNamedLock(lockName, fn) {
  if (globalThis.navigator?.locks?.request) {
    return navigator.locks.request(lockName, async () => await fn());
  }
  const prev = fallbackQueues.get(lockName) || Promise.resolve();
  let run;
  run = (async () => {
    try {
      await prev;
    } catch {
      // Ignore prior failure
    }
    try {
      return await fn();
    } finally {
      if (fallbackQueues.get(lockName) === run) {
        fallbackQueues.delete(lockName);
      }
    }
  })();
  fallbackQueues.set(lockName, run);
  return run;
}

export function generateOperationId() {
  return typeof crypto?.randomUUID === 'function'
    ? crypto.randomUUID()
    : `op-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Serializes destination folder lookup/creation and current-page bookmark creation across
 * concurrent reviews targeting the same `(parentId, folderName)`.
 */
export async function withDestinationLock(parentId, folderName, fn) {
  const normName = String(folderName || '').trim().toLowerCase();
  const lockName = `${LOCK_NAMES.DEST_PREFIX}${String(parentId || '1')}:${normName}`;
  return withNamedLock(lockName, fn);
}

/**
 * Holds a cross-realm Web Lock for the lifetime of an active organizing or Undo operation.
 * Chromium/Brave automatically releases the lock if the owning popup closes or crashes.
 */
export async function withOperationLock(opId, fn) {
  const lockName = `${LOCK_NAMES.OP_PREFIX}${opId}`;
  if (globalThis.navigator?.locks?.request) {
    return navigator.locks.request(lockName, async () => await fn());
  }
  const prev = fallbackQueues.get(lockName) || Promise.resolve();
  let run;
  run = (async () => {
    try {
      await prev;
    } catch {
      // Ignore prior failure
    }
    fallbackActiveOpLocks.add(lockName);
    try {
      return await fn();
    } finally {
      fallbackActiveOpLocks.delete(lockName);
      if (fallbackQueues.get(lockName) === run) {
        fallbackQueues.delete(lockName);
      }
    }
  })();
  fallbackQueues.set(lockName, run);
  return run;
}

/**
 * Acquires per-operation Web Locks for multiple `opIds` in deterministic sorted order
 * (preventing deadlocks) and holds ALL of them across `fn()` — used by Undo from claim
 * through final bookmark restore and journal deletion/update.
 */
export async function withOperationLocks(opIds, fn) {
  const uniqueSorted = [...new Set((opIds || []).filter(Boolean).map(String))].sort();
  const runAt = async (idx) => {
    if (idx >= uniqueSorted.length) {
      return await fn();
    }
    return withOperationLock(uniqueSorted[idx], () => runAt(idx + 1));
  };
  return runAt(0);
}

/**
 * Non-blocking liveness probe: returns true if an organizing operation's owner still holds
 * its per-operation Web Lock (meaning another window MUST NOT prune or evict its record).
 */
export async function isOperationAlive(opId, opRecord = null) {
  if (!opId) return false;
  const lockName = `${LOCK_NAMES.OP_PREFIX}${opId}`;
  if (globalThis.navigator?.locks?.request) {
    try {
      return await navigator.locks.request(lockName, { ifAvailable: true }, (lock) => {
        return lock === null;
      });
    } catch {
      return Boolean((opRecord?.inFlight || opRecord?.undoing) && (opRecord.leaseUntil || 0) > Date.now());
    }
  }
  return fallbackActiveOpLocks.has(lockName);
}

/**
 * Prunes expired/empty entries and enforces JOURNAL_MAX_ENTRIES.
 * - Never evicts entries present in `activeOpIds` (currently held by live organizers).
 * - When `protectedOpId` is specified and unexpired, retains it ahead of completed entries;
 *   if `activeOpIds` alone already occupies >= JOURNAL_MAX_ENTRIES slots (excluding a brand-new
 *   `protectedOpId`), returns `{ pruned, capacityBlocked: true }` so callers fail closed
 *   instead of evicting a live active organizer.
 */
export function pruneJournalMap(rawMap, now = Date.now(), protectedOpId = null, activeOpIds = new Set()) {
  const validActive = [];
  const validCompleted = [];

  for (const [key, entry] of Object.entries(rawMap || {})) {
    const isActive = key !== protectedOpId && activeOpIds.has(key);
    if (
      !entry ||
      typeof entry !== 'object' ||
      !Array.isArray(entry.items) ||
      entry.items.length === 0 ||
      ((entry.expiresAt || 0) <= now && !isActive)
    ) {
      continue;
    }
    if (isActive) {
      validActive.push([key, entry]);
    } else {
      validCompleted.push([key, entry]);
    }
  }

  // If existing active organizers already fill all JOURNAL_MAX_ENTRIES slots, refuse displacing them
  const protectedEntry = protectedOpId
    ? validCompleted.find(([k]) => k === protectedOpId) || null
    : null;

  if (protectedEntry && validActive.length >= JOURNAL_MAX_ENTRIES) {
    return {
      map: Object.fromEntries(validActive.slice(0, JOURNAL_MAX_ENTRIES)),
      capacityBlocked: true
    };
  }

  const othersCompleted = validCompleted.filter(([k]) => k !== protectedOpId);
  othersCompleted.sort((a, b) => {
    const expDiff = (b[1].expiresAt || 0) - (a[1].expiresAt || 0);
    if (expDiff !== 0) return expDiff;
    return (b[1].createdAt || 0) - (a[1].createdAt || 0);
  });

  const kept = [...validActive];
  if (protectedEntry) {
    kept.push(protectedEntry);
  }
  const remainingSlots = Math.max(0, JOURNAL_MAX_ENTRIES - kept.length);
  kept.push(...othersCompleted.slice(0, remainingSlots));

  return {
    map: Object.fromEntries(kept),
    capacityBlocked: false
  };
}

async function detectActiveOpIds(rawMap, skipOpId = null) {
  const active = new Set();
  for (const [key, entry] of Object.entries(rawMap || {})) {
    if (key === skipOpId || !entry || typeof entry !== 'object') continue;
    if (entry.inFlight || entry.undoing) {
      if (await isOperationAlive(key, entry)) {
        active.add(key);
      }
    }
  }
  return active;
}

/**
 * Serialized read + expired-entry prune returning ALL recoverable journal operations
 * for a given `pageUrlHash`.
 */
export async function readClusterJournalOperations(pageUrlHash) {
  if (!pageUrlHash || !globalThis.chrome?.storage?.session) return [];

  return withNamedLock(LOCK_NAMES.JOURNAL, async () => {
    try {
      const now = Date.now();
      const stored = await chrome.storage.session.get(STORAGE_KEYS.CLUSTER_UNDO);
      const rawMap = stored?.[STORAGE_KEYS.CLUSTER_UNDO] || {};
      const activeIds = await detectActiveOpIds(rawMap);
      const { map: prunedMap } = pruneJournalMap(rawMap, now, null, activeIds);
      if (Object.keys(prunedMap).length !== Object.keys(rawMap).length) {
        await chrome.storage.session.set({ [STORAGE_KEYS.CLUSTER_UNDO]: prunedMap });
      }
      const matches = [];
      for (const [opId, entry] of Object.entries(prunedMap)) {
        if (entry.pageUrlHash === pageUrlHash) {
          matches.push({ ...entry, opId });
        }
      }
      matches.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      return matches;
    } catch {
      return [];
    }
  });
}

/**
 * Serialized, revision-checked write/delete for a single durable operation `opId`.
 * - Never evicts another currently active in-flight organizer at the 20-slot cap.
 * - Verifies required initial writes (`throwOnError: true`) survived cap & expiry pruning.
 *
 * @returns {Promise<{ ok: boolean, rev?: number, conflict?: boolean, capacityFull?: boolean }>}
 */
export async function writeClusterOperation(opId, entryOrNull, opts = {}) {
  const { throwOnError = false, expectedRev = undefined } = opts;
  if (!opId || !globalThis.chrome?.storage?.session) {
    if (throwOnError) {
      throw new Error('Session storage is unavailable.');
    }
    return { ok: false };
  }

  return withNamedLock(LOCK_NAMES.JOURNAL, async () => {
    try {
      const now = Date.now();
      const stored = await chrome.storage.session.get(STORAGE_KEYS.CLUSTER_UNDO);
      const rawMap = stored?.[STORAGE_KEYS.CLUSTER_UNDO] || {};
      const activeIds = await detectActiveOpIds(rawMap, opId);
      const { map } = pruneJournalMap(rawMap, now, null, activeIds);
      const rawExisting = Object.hasOwn(rawMap, opId) ? rawMap[opId] : null;
      const isWrite = Boolean(
        entryOrNull && Array.isArray(entryOrNull.items) && entryOrNull.items.length > 0
      );
      const canReuseExpiredLive =
        rawExisting &&
        (rawExisting.inFlight || rawExisting.undoing) &&
        (!isWrite || (entryOrNull.expiresAt || 0) > now);
      const existing = Object.hasOwn(map, opId)
        ? map[opId]
        : canReuseExpiredLive
          ? rawExisting
          : null;

      if (expectedRev !== undefined) {
        const currentRev = existing ? Number(existing.rev || 0) : null;
        if (currentRev !== expectedRev) {
          return { ok: false, conflict: true };
        }
      }

      const nextRev = existing ? Number(existing.rev || 0) + 1 : 1;

      if (isWrite) {
        map[opId] = {
          ...entryOrNull,
          opId,
          rev: nextRev,
          createdAt: existing?.createdAt || entryOrNull.createdAt || now
        };
      } else {
        delete map[opId];
      }

      const { map: finalMap, capacityBlocked } = pruneJournalMap(
        map,
        now,
        isWrite ? opId : null,
        activeIds
      );

      if (capacityBlocked || (isWrite && !(opId in finalMap))) {
        if (throwOnError) {
          throw new Error(
            capacityBlocked
              ? 'All 20 session Undo slots are held by active operations.'
              : 'Session Undo journal entry did not survive expiration/capacity limits.'
          );
        }
        return { ok: false, capacityFull: capacityBlocked };
      }

      await chrome.storage.session.set({ [STORAGE_KEYS.CLUSTER_UNDO]: finalMap });
      return { ok: true, rev: isWrite ? nextRev : undefined };
    } catch (err) {
      if (throwOnError) throw err;
      return { ok: false };
    }
  });
}

/**
 * Atomically claims one or more completed operations for Undo BEFORE any bookmark mutation.
 * Only operations still present at their exact `expectedRev` (and not already claimed/in-flight)
 * are claimed (marking `undoing: true` and incrementing `rev`). Already-consumed operations
 * are returned in `staleOpIds` so stale windows never reverse later manual filing decisions.
 *
 * @param {Array<{ opId: string, expectedRev: number | undefined }>} opClaims
 * @returns {Promise<{ claimed: Array<{ opId: string, rev: number, entry: object }>, staleOpIds: string[] }>}
 */
export async function claimClusterOperationsForUndo(opClaims) {
  if (!Array.isArray(opClaims) || opClaims.length === 0 || !globalThis.chrome?.storage?.session) {
    return { claimed: [], staleOpIds: [] };
  }

  return withNamedLock(LOCK_NAMES.JOURNAL, async () => {
    const now = Date.now();
    const stored = await chrome.storage.session.get(STORAGE_KEYS.CLUSTER_UNDO);
    const rawMap = stored?.[STORAGE_KEYS.CLUSTER_UNDO] || {};
    const activeIds = await detectActiveOpIds(rawMap);
    const { map } = pruneJournalMap(rawMap, now, null, activeIds);

    const claimed = [];
    const staleOpIds = [];
    let mutated = false;

    for (const { opId, expectedRev } of opClaims) {
      const current = map[opId];
      if (!current || current.inFlight || current.undoing) {
        staleOpIds.push(opId);
        continue;
      }
      if (expectedRev !== undefined && Number(current.rev || 0) !== Number(expectedRev)) {
        staleOpIds.push(opId);
        continue;
      }
      const nextRev = Number(current.rev || 0) + 1;
      const updated = {
        ...current,
        undoing: true,
        leaseUntil: now + OPERATION_LEASE_MS,
        expiresAt: Math.max(Number(current.expiresAt || 0), now + OPERATION_LEASE_MS),
        rev: nextRev
      };
      map[opId] = updated;
      claimed.push({ opId, rev: nextRev, entry: updated });
      mutated = true;
    }

    if (mutated) {
      await chrome.storage.session.set({ [STORAGE_KEYS.CLUSTER_UNDO]: map });
    }

    return { claimed, staleOpIds };
  });
}

function pruneReviewHandles(rawHandles, now = Date.now()) {
  const out = {};
  for (const [k, v] of Object.entries(rawHandles || {})) {
    if (v && (v.expiresAt || 0) > now && !v.incognito && typeof v.tabId === 'number') {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Atomically stores an expiring URL-free review handle (`{ tabId, windowId, incognito: false, expiresAt }`)
 * under a serialized cross-realm lock so simultaneous fallback openings never clobber each other.
 */
export async function storeReviewHandle(tab) {
  if (!tab || tab.incognito || typeof tab.id !== 'number') {
    throw new Error('Refusing to store review handle for missing or private tab.');
  }
  const token =
    typeof crypto?.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  await withNamedLock(LOCK_NAMES.REVIEW_HANDLES, async () => {
    const now = Date.now();
    const stored = await chrome.storage.session.get(STORAGE_KEYS.REVIEW_HANDLES);
    const handles = pruneReviewHandles(stored?.[STORAGE_KEYS.REVIEW_HANDLES] || {}, now);

    handles[token] = {
      tabId: tab.id,
      windowId: tab.windowId,
      incognito: false,
      expiresAt: now + REVIEW_TOKEN_TTL_MS
    };

    await chrome.storage.session.set({ [STORAGE_KEYS.REVIEW_HANDLES]: handles });
  });

  return token;
}

/**
 * Atomically consumes (reads and deletes) a single-use review handle under lock.
 */
export async function consumeReviewHandle(token) {
  if (!token || !globalThis.chrome?.storage?.session) return null;

  return withNamedLock(LOCK_NAMES.REVIEW_HANDLES, async () => {
    try {
      const now = Date.now();
      const stored = await chrome.storage.session.get(STORAGE_KEYS.REVIEW_HANDLES);
      const rawHandles = stored?.[STORAGE_KEYS.REVIEW_HANDLES] || {};
      const handle = Object.hasOwn(rawHandles, token) ? rawHandles[token] : null;
      const handles = pruneReviewHandles(rawHandles, now);
      delete handles[token];
      await chrome.storage.session.set({ [STORAGE_KEYS.REVIEW_HANDLES]: handles });

      if (
        handle &&
        (handle.expiresAt || 0) > now &&
        !handle.incognito &&
        typeof handle.tabId === 'number'
      ) {
        return handle;
      }
      return null;
    } catch {
      return null;
    }
  });
}

/**
 * Atomically deletes an abandoned review handle (e.g. if window creation fails) under lock.
 */
export async function deleteReviewHandle(token) {
  if (!token || !globalThis.chrome?.storage?.session) return;

  await withNamedLock(LOCK_NAMES.REVIEW_HANDLES, async () => {
    try {
      const now = Date.now();
      const stored = await chrome.storage.session.get(STORAGE_KEYS.REVIEW_HANDLES);
      const rawHandles = stored?.[STORAGE_KEYS.REVIEW_HANDLES] || {};
      const hadToken = Object.hasOwn(rawHandles, token);
      const handles = pruneReviewHandles(rawHandles, now);
      delete handles[token];
      if (hadToken || Object.keys(handles).length !== Object.keys(rawHandles).length) {
        await chrome.storage.session.set({ [STORAGE_KEYS.REVIEW_HANDLES]: handles });
      }
    } catch {
      // Non-fatal
    }
  });
}
