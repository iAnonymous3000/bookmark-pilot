/**
 * Exclusive per-profile lock for the Bookmark Pilot POC launcher.
 *
 * The lock is a small JSON owner record at `<lockDir>/bp-poc-lock-<first 24 hex of sha256(canonicalDir)>.json`.
 *
 *  - Publishing is atomic. The complete record (pid, profileDir, port, startedAt, random nonce) is written to a
 *    unique temp file in the same directory and then hard-linked into place with `linkSync`, which fails with
 *    EEXIST while another launcher holds the lock. A lock file is therefore never observable empty or partial.
 *  - A lock we cannot parse is treated as held unless its mtime is older than `staleMs`, so a reader never
 *    mistakes a lock that is still being written (or one from an older launcher) for an abandoned one.
 *  - A lock is stale only if it parses and its pid is dead, or it does not parse and is older than `staleMs`.
 *    It is broken by renaming it to a unique side path and checking that the moved file is the same record that
 *    was judged stale (same inode and same bytes, so the random nonce is compared too). If the moved file is
 *    someone else's fresh lock, it is linked back into place and acquisition fails as "already running".
 *    Breaking is serialised by a short-lived breaker lock (`<lock>.breaker`, same atomic format), because with
 *    rename + restore alone a third launcher can take the path in the gap before the restore (two owners).
 *    Acquisition is retried a bounded number of times.
 *  - `updatePort` republishes via temp file + `renameSync`, and `release` unlinks the lock, but each only while
 *    the lock on disk still carries our nonce. A lock we cannot prove we own is never touched.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Unparseable locks younger than this are treated as held (being written, or from an older launcher). */
export const DEFAULT_STALE_MS = 60_000;
/** Bounded number of publish attempts; each retry follows a stale lock being broken or a lock vanishing. */
export const DEFAULT_MAX_ATTEMPTS = 5;
/** How long to keep re-checking while another live launcher holds the stale-lock breaker. */
export const DEFAULT_BREAKER_WAIT_MS = 2_000;
/** `err.code` of the error thrown when another live launcher owns the profile. */
export const PROFILE_LOCKED_CODE = 'EPROFILELOCKED';

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function profileLockPath(canonicalDir, lockDir = os.tmpdir()) {
  const key = crypto.createHash('sha256').update(String(canonicalDir), 'utf8').digest('hex').slice(0, 24);
  return path.join(lockDir, `bp-poc-lock-${key}.json`);
}

function randomTag() {
  return crypto.randomBytes(8).toString('hex');
}

function lockedError(message) {
  const err = new Error(message);
  err.code = PROFILE_LOCKED_CODE;
  return err;
}

function alreadyRunningError(snap, lockPath) {
  if (snap?.record) {
    return lockedError(
      `Bookmark Pilot POC launcher is already running for this profile (PID ${snap.record.pid}, port ${snap.record.port}). ` +
      `Close the running demo first or pass a different --profile directory.`
    );
  }
  return lockedError(
    `Bookmark Pilot POC launcher is already running for this profile (its lock ${lockPath} is still being written or is unreadable). ` +
    `Close the running demo first or pass a different --profile directory.`
  );
}

function parseRecord(raw) {
  try {
    const rec = JSON.parse(raw);
    if (rec && typeof rec === 'object' && Number.isInteger(rec.pid) && rec.pid > 0) return rec;
  } catch {
    // fall through: unparseable
  }
  return null;
}

/**
 * Reads identity and bytes of a lock file through ONE descriptor, so they describe the same inode.
 * Published lock inodes are never written after they are linked or renamed into place, so this is a
 * consistent snapshot. Returns null when the file does not exist.
 */
function snapshot(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    const raw = fs.readFileSync(fd, 'utf8');
    return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, raw, record: parseRecord(raw) };
  } finally {
    fs.closeSync(fd);
  }
}

/** Same inode AND same bytes: the bytes carry a random nonce, which also defeats inode-number reuse. */
function sameLock(a, b) {
  return Boolean(a && b) && a.dev === b.dev && a.ino === b.ino && a.raw === b.raw;
}

function isStale(snap, staleMs) {
  if (snap.record) return !isPidAlive(snap.record.pid);
  return Date.now() - snap.mtimeMs > staleMs;
}

/** Writes the complete record to a unique temp file next to the lock and returns its path. */
function writeTempRecord(lockPath, record) {
  const tmpPath = `${lockPath}.${process.pid}-${randomTag()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(record), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
  return tmpPath;
}

/** Atomically publishes `record` at lockPath. Returns false if a lock is already there. */
function tryPublish(lockPath, record) {
  const tmpPath = writeTempRecord(lockPath, record);
  try {
    fs.linkSync(tmpPath, lockPath);
    return true;
  } catch (err) {
    if (err?.code === 'EEXIST') return false;
    throw err;
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Moves the lock file at `filePath` aside if, and only if, it is still the record `inspected`.
 * Returns { status }:
 *  - 'removed'  it was `inspected`; it is gone now.
 *  - 'changed'  the path no longer held `inspected` (gone or replaced); nothing was touched.
 *  - 'restored' we moved a different, newer lock by mistake and linked it back (`moved` is its snapshot).
 *  - 'lost'     as 'restored', but another process took the path before we could link it back.
 */
function moveAsideIfSame(filePath, inspected) {
  // Re-read right before moving: if the path no longer names the record we judged stale, leave it.
  if (!sameLock(snapshot(filePath), inspected)) return { status: 'changed' };

  const sidePath = `${filePath}.stale-${process.pid}-${randomTag()}`;
  try {
    fs.renameSync(filePath, sidePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { status: 'changed' }; // someone else removed it first
    throw err;
  }

  const moved = snapshot(sidePath);
  if (sameLock(moved, inspected)) {
    fs.rmSync(sidePath, { force: true });
    return { status: 'removed' };
  }

  // We moved a lock that was published after our check. Put it back.
  let status = 'restored';
  try {
    fs.linkSync(sidePath, filePath);
  } catch {
    status = 'lost';
  }
  fs.rmSync(sidePath, { force: true });
  return { status, moved };
}

/**
 * Breaks the stale lock `inspected` while holding the profile's breaker lock (`<lock>.breaker`), so only one
 * process at a time can move a profile lock aside. Without it, two processes that both judged the same lock
 * stale can interleave so that one moves the other's freshly published lock away, and a third process
 * acquires the empty path before it can be linked back: two owners. The breaker is held for a few syscalls
 * and uses the same atomic record format, so a breaker left by a crashed launcher is itself stale (dead pid).
 * Returns the moveAsideIfSame outcome, or { status: 'busy' } when another live process holds the breaker.
 */
function breakStaleLockExclusively(lockPath, inspected, staleMs) {
  const breakerPath = `${lockPath}.breaker`;
  const breaker = { pid: process.pid, startedAt: new Date().toISOString(), nonce: crypto.randomBytes(16).toString('hex') };
  if (!tryPublish(breakerPath, breaker)) {
    const current = snapshot(breakerPath);
    if (current && isStale(current, staleMs)) moveAsideIfSame(breakerPath, current);
    return { status: 'busy' };
  }
  try {
    return moveAsideIfSame(lockPath, inspected);
  } finally {
    if (snapshot(breakerPath)?.record?.nonce === breaker.nonce) fs.rmSync(breakerPath, { force: true });
  }
}

function makeHandle(lockPath, record) {
  let released = false;
  let published = record;

  const weOwnIt = () => snapshot(lockPath)?.record?.nonce === record.nonce;

  return {
    lockPath,
    nonce: record.nonce,
    /** Republishes the record with the bound port. Returns true if published; never throws. */
    updatePort(actualPort) {
      if (released) return false;
      let tmpPath = null;
      try {
        if (!weOwnIt()) return false;
        const next = { ...published, port: actualPort };
        tmpPath = writeTempRecord(lockPath, next);
        fs.renameSync(tmpPath, lockPath);
        tmpPath = null;
        published = next;
        return true;
      } catch {
        return false; // non-fatal
      } finally {
        if (tmpPath) fs.rmSync(tmpPath, { force: true });
      }
    },
    /** Removes the lock only if it still carries our nonce. Returns true if removed; never throws. */
    release() {
      if (released) return false;
      released = true;
      try {
        if (!weOwnIt()) return false;
        fs.unlinkSync(lockPath);
        return true;
      } catch {
        return false;
      }
    }
  };
}

/**
 * Acquires the exclusive lock for `canonicalDir`, or throws an "already running" error
 * (err.code === PROFILE_LOCKED_CODE) when another live launcher holds it.
 */
export function acquireProfileLock(
  canonicalDir,
  port,
  {
    lockDir = os.tmpdir(),
    staleMs = DEFAULT_STALE_MS,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    breakerWaitMs = DEFAULT_BREAKER_WAIT_MS
  } = {}
) {
  const lockPath = profileLockPath(canonicalDir, lockDir);
  const record = {
    pid: process.pid,
    profileDir: canonicalDir,
    port,
    startedAt: new Date().toISOString(),
    nonce: crypto.randomBytes(16).toString('hex')
  };

  const breakerDeadline = Date.now() + breakerWaitMs;
  let attempts = 0;
  while (attempts < maxAttempts) {
    if (tryPublish(lockPath, record)) return makeHandle(lockPath, record);

    const current = snapshot(lockPath);
    if (!current) {
      attempts++; // released between our link attempt and our read
      continue;
    }
    if (!isStale(current, staleMs)) throw alreadyRunningError(current, lockPath);

    const outcome = breakStaleLockExclusively(lockPath, current, staleMs);
    if (outcome.status === 'busy') {
      // Another launcher is breaking this stale lock right now (a few syscalls). Re-check shortly.
      if (Date.now() > breakerDeadline) {
        throw lockedError(
          `Bookmark Pilot POC launcher is already running for this profile (another launcher is taking over its stale lock). ` +
          `Close the running demo first or pass a different --profile directory.`
        );
      }
      sleepMs(1 + crypto.randomInt(4));
      continue;
    }
    if (outcome.status === 'restored' || outcome.status === 'lost') {
      throw alreadyRunningError(outcome.moved, lockPath);
    }
    attempts++; // 'removed' or 'changed': try to publish again
  }
  throw new Error(`Could not acquire exclusive profile lock for ${canonicalDir}`);
}
