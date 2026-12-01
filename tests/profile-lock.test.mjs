/**
 * Tests for the POC launcher's per-profile lock (scripts/lib/profile-lock.mjs). No Brave needed.
 *
 * The race tests spawn real Node processes that all try to take the same lock at the same instant.
 * Set PROFILE_LOCK_MODULE=<path to a module exporting acquireProfileLock(dir, port, { lockDir })> to run
 * the same race harness against another implementation (e.g. a copy of the old algorithm), and
 * PROFILE_LOCK_RACE_ROUNDS=<n> to change how many rounds each race test runs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  acquireProfileLock,
  DEFAULT_STALE_MS,
  isPidAlive,
  PROFILE_LOCKED_CODE,
  profileLockPath
} from '../scripts/lib/profile-lock.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const LAUNCHER = path.join(ROOT, 'scripts/launch-brave-poc.mjs');
const LOCK_MODULE = process.env.PROFILE_LOCK_MODULE
  ? path.resolve(process.env.PROFILE_LOCK_MODULE)
  : path.join(ROOT, 'scripts/lib/profile-lock.mjs');
const RACE_CHILDREN = 8;
const RACE_ROUNDS = Number(process.env.PROFILE_LOCK_RACE_ROUNDS) || 5;
const PROFILE = '/Users/someone/bookmark-pilot-race-profile';
const ALREADY_RUNNING = /already running for this profile/;

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-lock-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Every file in lockDir whose name belongs to a profile lock (the lock, temp files, side files). */
function lockArtifacts(lockDir) {
  return fs.readdirSync(lockDir).filter((name) => name.startsWith('bp-poc-lock-')).sort();
}

function readRecord(lockPath) {
  return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
}

function setAge(filePath, ageMs) {
  const when = (Date.now() - ageMs) / 1000;
  fs.utimesSync(filePath, when, when);
}

/** PID of a process that has already exited. */
function deadPid() {
  const { pid, status } = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.equal(status, 0);
  assert.equal(isPidAlive(pid), false, `pid ${pid} should be dead`);
  return pid;
}

function isLockedError(err) {
  return err?.code === PROFILE_LOCKED_CODE && ALREADY_RUNNING.test(err.message);
}

// ---------------------------------------------------------------------------------------------
// Race harness
// ---------------------------------------------------------------------------------------------

const CHILD_SOURCE = `
import fs from 'node:fs';
const { acquireProfileLock } = await import(process.env.BP_LOCK_MODULE_URL);
const goFile = process.env.BP_GO_FILE;
process.stdout.write('ready\\n');
// Busy-wait so all children start within microseconds of each other.
while (!fs.existsSync(goFile)) {}
let handle = null;
let result;
try {
  handle = acquireProfileLock(process.env.BP_PROFILE, Number(process.env.BP_PORT), { lockDir: process.env.BP_LOCK_DIR });
  result = { acquired: true, pid: process.pid };
} catch (err) {
  result = { acquired: false, pid: process.pid, code: err?.code ?? null, message: String(err?.message ?? err) };
}
process.stdout.write(JSON.stringify(result) + '\\n');
if (handle) {
  // Hold the lock until the parent has every child's result (it then closes our stdin), so no child
  // can legitimately acquire the lock after we release it.
  await new Promise((resolve) => {
    process.stdin.on('data', () => {});
    process.stdin.once('end', resolve);
  });
  handle.release();
}
process.exit(0);
`;

function writeChildScript(dir) {
  const file = path.join(dir, 'race-child.mjs');
  fs.writeFileSync(file, CHILD_SOURCE);
  return file;
}

/** Runs one round: N processes call acquireProfileLock for the same profile at once. Returns their results. */
async function runRaceRound({ childScript, lockDir, profile = PROFILE, n = RACE_CHILDREN }) {
  const goFile = path.join(path.dirname(childScript), `go-${crypto.randomUUID()}`);
  const procs = [];
  try {
    for (let i = 0; i < n; i++) {
      const child = spawn(process.execPath, [childScript], {
        env: {
          ...process.env,
          BP_LOCK_MODULE_URL: pathToFileURL(LOCK_MODULE).href,
          BP_LOCK_DIR: lockDir,
          BP_GO_FILE: goFile,
          BP_PROFILE: profile,
          BP_PORT: String(42000 + i)
        },
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
      const exited = new Promise((resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal, stderr: () => stderr }));
      });
      const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      procs.push({ child, lines, exited });
    }

    const nextLine = async (p) => {
      const { value, done } = await p.lines.next();
      if (done) {
        const ex = await p.exited;
        throw new Error(`race child exited early (code ${ex.code}, signal ${ex.signal}): ${ex.stderr()}`);
      }
      return value;
    };

    const ready = await Promise.all(procs.map(nextLine));
    assert.ok(ready.every((line) => line === 'ready'), `unexpected child output: ${ready}`);
    fs.writeFileSync(goFile, '');

    const results = (await Promise.all(procs.map(nextLine))).map((line) => JSON.parse(line));
    for (const p of procs) p.child.stdin.end();
    const exits = await Promise.all(procs.map((p) => p.exited));
    for (const ex of exits) assert.equal(ex.code, 0, `race child failed: ${ex.stderr()}`);
    return results;
  } finally {
    for (const p of procs) {
      if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
    }
    fs.rmSync(goFile, { force: true });
  }
}

/** Runs `rounds` race rounds and asserts exactly one owner each time, reporting totals on failure. */
async function assertRaceHasOneOwner(t, { rounds = RACE_ROUNDS, prepare = () => {} } = {}) {
  const work = makeTempDir(t);
  const lockDir = path.join(work, 'locks');
  fs.mkdirSync(lockDir);
  const childScript = writeChildScript(work);

  const owners = [];
  const otherFailures = [];
  const leftovers = [];
  for (let round = 0; round < rounds; round++) {
    prepare({ lockDir, round });
    const results = await runRaceRound({ childScript, lockDir });
    owners.push(results.filter((r) => r.acquired).length);
    otherFailures.push(...results.filter((r) => !r.acquired && !ALREADY_RUNNING.test(r.message)).map((r) => r.message));
    // A correct lock leaves nothing behind once the single owner releases. Clean up for the next round either way.
    const left = lockArtifacts(lockDir);
    leftovers.push(...left);
    for (const name of left) fs.rmSync(path.join(lockDir, name), { force: true });
  }

  const multi = owners.filter((n) => n > 1).length;
  const none = owners.filter((n) => n === 0).length;
  const summary =
    `module=${path.relative(ROOT, LOCK_MODULE) || LOCK_MODULE}; ${rounds} rounds x ${RACE_CHILDREN} processes; ` +
    `rounds with >1 owner: ${multi}; rounds with 0 owners: ${none}; owners per round: [${owners.join(',')}]; ` +
    `losers without "already running": ${otherFailures.length} ${JSON.stringify([...new Set(otherFailures)])}; ` +
    `leftover lock files: ${leftovers.length}`;
  t.diagnostic(summary);

  assert.equal(multi + none, 0, summary);
  assert.equal(otherFailures.length, 0, summary);
  assert.deepEqual(leftovers, [], summary);
}

test('race: of 8 launchers starting at once, exactly one gets the lock and the rest are "already running"', { timeout: 300_000 }, async (t) => {
  await assertRaceHasOneOwner(t);
});

test('race: 8 launchers at once against a stale lock (dead pid / old empty file), exactly one takes it over', { timeout: 300_000 }, async (t) => {
  const pid = deadPid();
  await assertRaceHasOneOwner(t, {
    prepare({ lockDir, round }) {
      const lockPath = profileLockPath(PROFILE, lockDir);
      if (round % 2 === 0) {
        fs.writeFileSync(lockPath, JSON.stringify({ pid, profileDir: PROFILE, port: 1, startedAt: new Date().toISOString(), nonce: 'dead' }));
      } else {
        fs.writeFileSync(lockPath, '');
        setAge(lockPath, 2 * DEFAULT_STALE_MS);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Single-process behaviour
// ---------------------------------------------------------------------------------------------

test('lock file keeps its name, holds a complete owner record, and leaves no temp files', (t) => {
  const lockDir = makeTempDir(t);
  const expectedName = `bp-poc-lock-${crypto.createHash('sha256').update(PROFILE, 'utf8').digest('hex').slice(0, 24)}.json`;
  assert.equal(profileLockPath(PROFILE, lockDir), path.join(lockDir, expectedName));
  assert.equal(profileLockPath(PROFILE), path.join(os.tmpdir(), expectedName), 'lockDir defaults to os.tmpdir()');

  const handle = acquireProfileLock(PROFILE, 41731, { lockDir });
  assert.equal(handle.lockPath, path.join(lockDir, expectedName));
  assert.deepEqual(lockArtifacts(lockDir), [expectedName]);
  const rec = readRecord(handle.lockPath);
  assert.equal(rec.pid, process.pid);
  assert.equal(rec.profileDir, PROFILE);
  assert.equal(rec.port, 41731);
  assert.ok(!Number.isNaN(Date.parse(rec.startedAt)));
  assert.match(rec.nonce, /^[0-9a-f]{32}$/);
  assert.equal(rec.nonce, handle.nonce);

  assert.equal(handle.release(), true);
  assert.deepEqual(lockArtifacts(lockDir), []);
  assert.equal(handle.release(), false, 'second release is a no-op');
});

test('a live owner blocks acquisition with the existing "already running" message', (t) => {
  const lockDir = makeTempDir(t);
  const owner = acquireProfileLock(PROFILE, 1111, { lockDir });
  const before = fs.readFileSync(owner.lockPath, 'utf8');
  assert.throws(
    () => acquireProfileLock(PROFILE, 2222, { lockDir }),
    (err) =>
      err.code === PROFILE_LOCKED_CODE &&
      err.message ===
        `Bookmark Pilot POC launcher is already running for this profile (PID ${process.pid}, port 1111). ` +
        `Close the running demo first or pass a different --profile directory.`
  );
  // Even a very old mtime does not make a live owner's lock stale.
  setAge(owner.lockPath, 10 * DEFAULT_STALE_MS);
  assert.throws(() => acquireProfileLock(PROFILE, 2222, { lockDir }), isLockedError);
  assert.equal(fs.readFileSync(owner.lockPath, 'utf8'), before);
  assert.deepEqual(lockArtifacts(lockDir), [path.basename(owner.lockPath)]);
  owner.release();
});

test('an empty or partial lock younger than the threshold blocks acquisition and is left untouched', (t) => {
  const lockDir = makeTempDir(t);
  const lockPath = profileLockPath(PROFILE, lockDir);
  const bodies = ['', '{', '{"pid":', '{"pid": 4242, "profileDir": "/x", "po', '{}', 'null', '{"pid":"4242"}'];
  for (const body of bodies) {
    fs.writeFileSync(lockPath, body);
    // Default threshold, and an explicit one, with the file just under it.
    assert.throws(() => acquireProfileLock(PROFILE, 1, { lockDir }), isLockedError, `body ${JSON.stringify(body)}`);
    setAge(lockPath, 5_000);
    assert.throws(() => acquireProfileLock(PROFILE, 1, { lockDir, staleMs: 10_000 }), isLockedError, `body ${JSON.stringify(body)}`);
    assert.equal(fs.readFileSync(lockPath, 'utf8'), body);
    assert.deepEqual(lockArtifacts(lockDir), [path.basename(lockPath)], 'no temp or side files left behind');
  }
});

test('stale locks are taken over: unparseable and older than the threshold, or a dead pid', (t) => {
  const lockDir = makeTempDir(t);
  const lockPath = profileLockPath(PROFILE, lockDir);
  const pid = deadPid();
  const cases = [
    { name: 'empty file older than the default threshold', body: '', ageMs: 2 * DEFAULT_STALE_MS, opts: {} },
    { name: 'partial record older than a custom threshold', body: '{"pid":', ageMs: 5_000, opts: { staleMs: 1_000 } },
    {
      name: 'dead pid with a fresh mtime',
      body: JSON.stringify({ pid, profileDir: PROFILE, port: 9, startedAt: new Date().toISOString(), nonce: 'f'.repeat(32) }),
      ageMs: 0,
      opts: {}
    },
    {
      name: 'dead pid in a record from the old launcher (no nonce)',
      body: JSON.stringify({ pid, profileDir: PROFILE, port: 9, startedAt: new Date().toISOString() }),
      ageMs: 0,
      opts: {}
    }
  ];
  for (const c of cases) {
    fs.writeFileSync(lockPath, c.body);
    if (c.ageMs) setAge(lockPath, c.ageMs);
    const handle = acquireProfileLock(PROFILE, 5150, { lockDir, ...c.opts });
    const rec = readRecord(lockPath);
    assert.equal(rec.pid, process.pid, c.name);
    assert.equal(rec.nonce, handle.nonce, c.name);
    assert.equal(rec.port, 5150, c.name);
    assert.deepEqual(lockArtifacts(lockDir), [path.basename(lockPath)], `${c.name}: no side files left`);
    assert.equal(handle.release(), true, c.name);
    assert.deepEqual(lockArtifacts(lockDir), [], c.name);
  }
});

test('stale-lock breaking is serialised: a crashed breaker is recovered, a live one is waited on', (t) => {
  const lockDir = makeTempDir(t);
  const lockPath = profileLockPath(PROFILE, lockDir);
  const breakerPath = `${lockPath}.breaker`;
  const pid = deadPid();
  const staleLock = JSON.stringify({ pid, profileDir: PROFILE, port: 9, startedAt: new Date().toISOString(), nonce: 'd'.repeat(32) });

  // A breaker left behind by a launcher that died mid-break does not block recovery.
  fs.writeFileSync(lockPath, staleLock);
  fs.writeFileSync(breakerPath, JSON.stringify({ pid, startedAt: new Date().toISOString(), nonce: 'c'.repeat(32) }));
  const handle = acquireProfileLock(PROFILE, 1, { lockDir });
  assert.equal(readRecord(lockPath).nonce, handle.nonce);
  assert.deepEqual(lockArtifacts(lockDir), [path.basename(lockPath)], 'stale breaker and side files are gone');
  handle.release();

  // While a live process holds the breaker, the stale lock is left alone and acquisition gives up as "already running".
  fs.writeFileSync(lockPath, staleLock);
  const liveBreaker = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce: 'b'.repeat(32) });
  fs.writeFileSync(breakerPath, liveBreaker);
  assert.throws(() => acquireProfileLock(PROFILE, 1, { lockDir, breakerWaitMs: 50 }), isLockedError);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), staleLock);
  assert.equal(fs.readFileSync(breakerPath, 'utf8'), liveBreaker);
});

test('release and updatePort only act on a lock whose nonce is ours', (t) => {
  const lockDir = makeTempDir(t);
  const handle = acquireProfileLock(PROFILE, 1, { lockDir });
  const { lockPath } = handle;
  const original = readRecord(lockPath);

  // Owner: updatePort republishes the full record with the same identity.
  assert.equal(handle.updatePort(4321), true);
  assert.deepEqual(readRecord(lockPath), { ...original, port: 4321 });
  assert.deepEqual(lockArtifacts(lockDir), [path.basename(lockPath)], 'no temp file left by updatePort');

  // Someone else's lock now sits at the path (different nonce): we must not touch it.
  const foreign = JSON.stringify({ pid: process.pid, profileDir: PROFILE, port: 7, startedAt: new Date().toISOString(), nonce: 'e'.repeat(32) });
  fs.writeFileSync(lockPath, foreign);
  assert.equal(handle.updatePort(9999), false);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), foreign);
  assert.equal(handle.release(), false);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), foreign, 'non-owner release must not delete the lock');

  // Unparseable content cannot be proven ours either.
  fs.writeFileSync(lockPath, '');
  setAge(lockPath, 5_000);
  const other = acquireProfileLock(PROFILE, 2, { lockDir, staleMs: 1_000 }); // takes over the old empty file
  fs.writeFileSync(lockPath, '{"pid":');
  assert.equal(other.release(), false);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), '{"pid":');

  // A lock that has disappeared: release and updatePort are harmless no-ops.
  fs.rmSync(lockPath);
  const third = acquireProfileLock(PROFILE, 3, { lockDir });
  fs.rmSync(lockPath);
  assert.equal(third.updatePort(5), false);
  assert.equal(third.release(), false);
  assert.deepEqual(lockArtifacts(lockDir), []);
});

test('the launcher still links against the lock module (--help exits before any lock, ZIP or Brave work)', () => {
  const res = spawnSync(process.execPath, [LAUNCHER, '--help'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^Usage: node scripts\/launch-brave-poc\.mjs/);
});
