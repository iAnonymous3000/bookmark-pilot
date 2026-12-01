#!/usr/bin/env node
/**
 * Reproducible Brave Desktop POC Launcher for Bookmark Pilot.
 *
 * Security & reproducibility guarantees:
 *  - Pins and enforces the exact reviewed release ZIP SHA-256 and 18-file manifest
 *    BEFORE staging or touching any target directory.
 *  - Never ships or embeds a pre-built browser profile. Refuses to mutate, clear,
 *    or reset any non-empty directory that does not carry a valid kit ownership
 *    marker, and guards against concurrent/double launches via an exclusive lock.
 *  - Seeds the reviewed pre-demo tree from poc/seed.json inside the MV3 service
 *    worker (zero leftover seeding tabs), waits for Brave's graceful shutdown
 *    (no premature SIGTERM), and verifies all 19 bookmarks survive restart in an
 *    independent second Brave process before marking the profile ready.
 *  - Serves bundled offline POC fixtures on dual-stack loopback (127.0.0.1 + ::1)
 *    with per-instance nonce & content verification on every advertised URL.
 *  - Launches visible Brave Desktop with NO DevTools listener, NO sandbox bypass,
 *    and NO pre-granted optional host permissions.
 *
 * Usage:
 *   node scripts/launch-brave-poc.mjs [--profile <dir>] [--port <n>] [--reset] [--seed-only]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { loadSeedData, SEED_PATH, startFixtureServer } from '../poc/fixture-server.mjs';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
const ZIP_PATH = path.join(PROJECT_ROOT, 'dist/bookmark-pilot-v1.0.0.zip');
const DEFAULT_BRAVE_BIN = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';

const EXPECTED_RELEASE_ZIP_SHA256 =
  '070143095f47d18c7a1f0c4d6e8725790ca3cd6c6778f768c35843f33e780300';

const EXPECTED_RUNTIME_FILES = [
  'icons/icon-128.png',
  'icons/icon-16.png',
  'icons/icon-48.png',
  'manifest.json',
  'src/background/service-worker.js',
  'src/core/bookmark-tree.js',
  'src/core/local-llm.js',
  'src/core/page-extractor.js',
  'src/core/ranker.js',
  'src/core/session-store.js',
  'src/core/settings.js',
  'src/options/options.css',
  'src/options/options.html',
  'src/options/options.js',
  'src/popup/popup.css',
  'src/popup/popup.html',
  'src/popup/popup.js',
  'src/shared/theme.css'
];

const MARKER_FILENAME = '.bookmark-pilot-poc-profile.json';
const MARKER_FORMAT = 'bookmark-pilot-poc-profile-v3';
const MARKER_OWNER = 'bookmark-pilot-poc';

function parseArgs(argv) {
  const opts = {
    profileDir: path.join(os.tmpdir(), 'bookmark-pilot-brave-poc-profile'),
    port: 41731,
    reset: false,
    seedOnly: false,
    braveBin: process.env.BRAVE_BIN || DEFAULT_BRAVE_BIN,
    help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--reset') opts.reset = true;
    else if (a === '--seed-only') opts.seedOnly = true;
    else if (a === '--profile' && argv[i + 1]) opts.profileDir = path.resolve(argv[++i]);
    else if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a === '--brave' && argv[i + 1]) opts.braveBin = path.resolve(argv[++i]);
    else throw new Error(`Unknown or incomplete argument: ${a}`);
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    throw new Error(`Invalid --port value: ${opts.port}`);
  }
  return opts;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function listFilesRel(rootDir) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(rootDir, full));
    }
  }
  walk(rootDir);
  out.sort();
  return out;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function canonicalProfilePath(targetDir) {
  const resolved = path.resolve(targetDir);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function assertSafeProfilePath(targetDir) {
  const canonical = canonicalProfilePath(targetDir);
  const forbidden = new Set([
    '/',
    path.resolve(os.homedir()),
    path.resolve(os.tmpdir()),
    canonicalProfilePath(os.tmpdir()),
    path.resolve(PROJECT_ROOT),
    canonicalProfilePath(PROJECT_ROOT)
  ]);
  if (forbidden.has(canonical) || canonical.length < 6) {
    throw new Error(`Refusing unsafe --profile directory: ${canonical}`);
  }
  if (fs.existsSync(targetDir)) {
    const st = fs.lstatSync(targetDir);
    if (!st.isDirectory()) {
      throw new Error(`--profile target exists and is not a directory: ${targetDir}`);
    }
  }
  return canonical;
}

function checkBraveSingletonLock(profileDir) {
  const singletonPath = path.join(profileDir, 'SingletonLock');
  try {
    const st = fs.lstatSync(singletonPath);
    if (st.isSymbolicLink()) {
      const target = fs.readlinkSync(singletonPath);
      const m = target.match(/-(\d+)$/);
      const pid = m ? Number(m[1]) : 0;
      if (isPidAlive(pid)) {
        throw new Error(
          `Brave Browser (PID ${pid}) is currently running against ${profileDir}. Close that Brave window before relaunching or resetting.`
        );
      }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

/**
 * Acquires an atomic exclusive lock in os.tmpdir() keyed by canonical profile path.
 * Survives --reset replacement of profileDir and prevents double launches.
 */
function acquireProfileLock(canonicalDir, port) {
  const lockPath = path.join(os.tmpdir(), `bp-poc-lock-${sha256Text(canonicalDir).slice(0, 24)}.json`);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        const body = JSON.stringify({
          pid: process.pid,
          profileDir: canonicalDir,
          port,
          startedAt: new Date().toISOString()
        });
        fs.writeFileSync(fd, body, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        lockPath,
        updatePort(actualPort) {
          if (released) return;
          try {
            fs.writeFileSync(
              lockPath,
              JSON.stringify({
                pid: process.pid,
                profileDir: canonicalDir,
                port: actualPort,
                startedAt: new Date().toISOString()
              }),
              'utf8'
            );
          } catch {
            // non-fatal
          }
        },
        release() {
          if (released) return;
          released = true;
          try {
            const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            if (cur?.pid === process.pid) fs.rmSync(lockPath, { force: true });
          } catch {
            fs.rmSync(lockPath, { force: true });
          }
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let existing = null;
      try {
        existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      } catch {
        existing = null;
      }
      if (existing && isPidAlive(existing.pid)) {
        throw new Error(
          `Bookmark Pilot POC launcher is already running for this profile (PID ${existing.pid}, port ${existing.port}). ` +
          `Close the running demo first or pass a different --profile directory.`
        );
      }
      // Stale lock from a dead process — remove and retry once
      fs.rmSync(lockPath, { force: true });
    }
  }
  throw new Error(`Could not acquire exclusive profile lock for ${canonicalDir}`);
}

/**
 * Verifies the release ZIP against the pinned SHA-256 and exact 18 runtime files
 * inside a temporary staging directory BEFORE touching any profile directory.
 */
function stageAndVerifyReleaseZip(zipPath) {
  if (!fs.existsSync(zipPath)) {
    throw new Error(`Release ZIP not found at ${zipPath}. Run "npm run package" first.`);
  }
  const zipSha256 = sha256File(zipPath);
  if (zipSha256 !== EXPECTED_RELEASE_ZIP_SHA256) {
    throw new Error(
      `Release ZIP SHA-256 mismatch!\n` +
      `  Expected: ${EXPECTED_RELEASE_ZIP_SHA256}\n` +
      `  Actual:   ${zipSha256}\n` +
      `Refusing to extract or modify any profile.`
    );
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-verify-zip-'));
  try {
    execFileSync('unzip', ['-q', zipPath, '-d', stageDir], { stdio: 'pipe' });
    const actualFiles = listFilesRel(stageDir);
    if (
      actualFiles.length !== EXPECTED_RUNTIME_FILES.length ||
      actualFiles.some((f, i) => f !== EXPECTED_RUNTIME_FILES[i])
    ) {
      throw new Error(
        `Release ZIP runtime file list does not match the expected 18 reviewed files.\n` +
        `  Actual (${actualFiles.length}): ${actualFiles.join(', ')}`
      );
    }
    return {
      zipSha256,
      stageDir,
      fileCount: actualFiles.length,
      cleanup() {
        fs.rmSync(stageDir, { recursive: true, force: true });
      }
    };
  } catch (err) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

function compareDirToStage(extDir, stageDir) {
  const actualFiles = listFilesRel(extDir);
  if (actualFiles.length !== EXPECTED_RUNTIME_FILES.length) return false;
  for (let i = 0; i < EXPECTED_RUNTIME_FILES.length; i++) {
    const rel = EXPECTED_RUNTIME_FILES[i];
    if (actualFiles[i] !== rel) return false;
    const expBuf = fs.readFileSync(path.join(stageDir, rel));
    const actBuf = fs.readFileSync(path.join(extDir, rel));
    if (!expBuf.equals(actBuf)) return false;
  }
  return true;
}

function syncUnpackedFromStage(extDir, stageDir) {
  if (compareDirToStage(extDir, stageDir)) {
    return { reextracted: false };
  }
  fs.rmSync(extDir, { recursive: true, force: true });
  fs.cpSync(stageDir, extDir, { recursive: true });
  if (!compareDirToStage(extDir, stageDir)) {
    throw new Error(`Byte-for-byte parity check failed after copying verified extension to ${extDir}`);
  }
  return { reextracted: true };
}

function readOwnershipMarker(profileDir) {
  const markerPath = path.join(profileDir, MARKER_FILENAME);
  if (!fs.existsSync(markerPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.format === MARKER_FORMAT &&
      parsed.owner === MARKER_OWNER
    ) {
      return parsed;
    }
    return { malformed: true };
  } catch {
    return { malformed: true };
  }
}

function classifyProfileTarget(profileDir, reset, expectedSeedSha) {
  if (!fs.existsSync(profileDir)) {
    return { action: 'create', marker: null };
  }

  const entries = fs.readdirSync(profileDir);
  if (entries.length === 0) {
    return { action: 'create', marker: null };
  }

  const marker = readOwnershipMarker(profileDir);
  if (!marker || marker.malformed) {
    throw new Error(
      `Refusing to ${reset ? 'reset' : 'seed or reuse'} non-empty directory without a valid Bookmark Pilot POC ownership marker: ${profileDir}\n` +
      `Pass a new empty --profile directory instead.`
    );
  }

  if (reset) {
    return { action: 'reset', marker };
  }

  // Reusing without --reset: require intact marker fields AND real Brave profile artifacts on disk
  const bookmarksFile = path.join(profileDir, 'Default/Bookmarks');
  const unpackedManifest = path.join(profileDir, '_extension_unpacked/manifest.json');
  const validFields =
    marker.zipSha256 === EXPECTED_RELEASE_ZIP_SHA256 &&
    marker.seedSha256 === expectedSeedSha &&
    typeof marker.extId === 'string' &&
    /^[a-p]{32}$/.test(marker.extId) &&
    marker.seededUrlCount === 19 &&
    fs.existsSync(bookmarksFile) &&
    fs.statSync(bookmarksFile).isFile() &&
    fs.existsSync(unpackedManifest);

  if (!validFields) {
    throw new Error(
      `Existing POC profile at ${profileDir} is incomplete, stale, or mismatched.\n` +
      `Re-run with --reset to rebuild a verified pre-demo profile.`
    );
  }

  return { action: 'reuse', marker };
}

function flattenExpectedSeed(seed) {
  const expectedBarUrls = [];
  const expectedFolders = [];
  function walk(node) {
    if (node.type === 'folder') {
      expectedFolders.push(node.title);
      for (const c of node.children || []) walk(c);
    } else if (node.url) {
      expectedBarUrls.push(node.url);
    }
  }
  for (const item of seed.bookmarksBar || []) walk(item);
  const expectedOtherUrls = (seed.otherBookmarks || []).map((b) => b.url);
  return {
    expectedFolders: expectedFolders.sort(),
    expectedBarUrls: expectedBarUrls.sort(),
    expectedOtherUrls: expectedOtherUrls.sort(),
    expectedAllUrls: [...expectedBarUrls, ...expectedOtherUrls].sort(),
    expectedBarLooseCount: (seed.bookmarksBar || []).filter((x) => x.type === 'bookmark').length
  };
}

class MiniCdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }
  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', (e) => reject(new Error(`CDP WS error: ${e.message || e}`)));
      ws.addEventListener('message', (evt) => {
        const msg = JSON.parse(String(evt.data));
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
          else res(msg.result);
        }
      });
    });
  }
  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      this.ws.send(JSON.stringify(payload));
    });
  }
  async eval(sessionId, expression) {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Runtime error');
    }
    return res.result?.value;
  }
  close() {
    try { this.ws?.close(); } catch { /* ignore */ }
  }
}

async function waitFor(fn, timeoutMs = 20_000, intervalMs = 120) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms${lastErr ? `: ${lastErr.message}` : ''}`);
}

/**
 * Runs a headless Brave session attached directly to Bookmark Pilot's MV3 service
 * worker (opening zero extra pages), executes `taskFn(cdp, swSessionId, extId)`,
 * sends Browser.close, and WAITS for actual graceful process exit (never sending
 * premature SIGTERM that can drop Chromium's debounced Bookmarks flush).
 */
async function runGracefulHeadlessBrave({ braveBin, profileDir, extDir, taskFn }) {
  const proc = spawn(
    braveBin,
    [
      '--headless=new',
      `--user-data-dir=${profileDir}`,
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-brave-update',
      '--disable-sync',
      'about:blank'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let stderrBuf = '';
  proc.stderr.on('data', (d) => { stderrBuf += d.toString('utf8'); });

  const exitPromise = new Promise((resolve) => {
    proc.once('exit', (code, signal) => resolve({ code, signal }));
  });

  let cdp = null;
  let result = null;
  let taskFailed = false;

  try {
    const wsUrl = await waitFor(() => {
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      return m ? m[1] : null;
    }, 25_000);

    cdp = new MiniCdp(wsUrl);
    await cdp.connect();

    const swTarget = await waitFor(async () => {
      const { targetInfos } = await cdp.send('Target.getTargets');
      return targetInfos.find(
        (t) => t.type === 'service_worker' && t.url.endsWith('/src/background/service-worker.js')
      );
    }, 20_000);
    const extId = new URL(swTarget.url).hostname;

    const { sessionId: swSession } = await cdp.send('Target.attachToTarget', {
      targetId: swTarget.targetId,
      flatten: true
    });
    await cdp.send('Runtime.enable', {}, swSession);

    // The worker target becomes attachable before its extension bindings are installed, so an
    // immediate evaluate can fail with "chrome is not defined". Wait until every API the seed and
    // verify tasks use is present before running them.
    await waitFor(
      () =>
        cdp.eval(
          swSession,
          `typeof chrome !== 'undefined' && Boolean(chrome.bookmarks && chrome.storage?.local && chrome.storage?.session && chrome.permissions)`
        ),
      15_000
    );

    result = await taskFn(cdp, swSession, extId);

    // Allow Chromium's bookmark/storage writer to settle before graceful Browser.close
    await new Promise((r) => setTimeout(r, 500));
    await cdp.send('Browser.close').catch(() => {});
  } catch (err) {
    taskFailed = true;
    throw err;
  } finally {
    cdp?.close();
    if (taskFailed) {
      if (proc.exitCode === null) proc.kill('SIGTERM');
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 4000))]);
    } else {
      // Wait for REAL graceful exit (up to 20s) — NEVER cut off bookmark flush with premature SIGTERM!
      const exitResult = await Promise.race([
        exitPromise,
        new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 20_000))
      ]);
      if (exitResult.timedOut) {
        proc.kill('SIGTERM');
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 4000))]);
        throw new Error('Headless Brave did not exit gracefully within 20s after Browser.close; aborting to avoid unpersisted bookmarks.');
      }
    }
    // Remove DevToolsActivePort and headless session tabs so visible Brave opens ONLY the 4 fixture tabs
    fs.rmSync(path.join(profileDir, 'DevToolsActivePort'), { force: true });
    fs.rmSync(path.join(profileDir, 'Default/Sessions'), { recursive: true, force: true });
  }

  return result;
}

/**
 * Seeds the clean pre-demo bookmark tree in Pass 1 (with graceful shutdown), then
 * verifies in an INDEPENDENT Pass 2 Brave process that all 19 seeded bookmarks,
 * 5 folders, 0 loopback URLs, and 0 optional host grants persisted cleanly across restart.
 */
async function seedAndVerifyPersistence({ braveBin, profileDir, extDir, seed }) {
  const expected = flattenExpectedSeed(seed);

  // Pass 1: Seed via MV3 service worker (no Options tab opened) & close gracefully
  const seeded = await runGracefulHeadlessBrave({
    braveBin,
    profileDir,
    extDir,
    async taskFn(cdp, swSession, extId) {
      await cdp.eval(
        swSession,
        `(async (seedData) => {
          for (const rootId of ['1', '2']) {
            const kids = await chrome.bookmarks.getChildren(rootId);
            for (const k of kids) await chrome.bookmarks.removeTree(k.id);
          }
          await chrome.storage.local.clear();
          await chrome.storage.session.clear();

          async function createNode(parentId, node) {
            if (node.type === 'folder') {
              const f = await chrome.bookmarks.create({ parentId, title: node.title });
              for (const child of node.children || []) {
                await createNode(f.id, child);
              }
            } else {
              await chrome.bookmarks.create({ parentId, title: node.title, url: node.url });
            }
          }

          for (const item of seedData.bookmarksBar) await createNode('1', item);
          for (const item of seedData.otherBookmarks) await createNode('2', item);
          return true;
        })(${JSON.stringify(seed)})`
      );
      return { extId };
    }
  });

  // Verify Default/Bookmarks actually flushed on disk
  const bookmarksFile = path.join(profileDir, 'Default/Bookmarks');
  if (!fs.existsSync(bookmarksFile)) {
    throw new Error(`Seeding did not produce ${bookmarksFile} after graceful Brave exit.`);
  }

  // Pass 2: Independent fresh Brave process verifying the persisted tree survived shutdown
  const verified = await runGracefulHeadlessBrave({
    braveBin,
    profileDir,
    extDir,
    async taskFn(cdp, swSession, extId) {
      const snapshot = await cdp.eval(
        swSession,
        `(async () => {
          const barKids = await chrome.bookmarks.getChildren('1');
          const otherKids = await chrome.bookmarks.getChildren('2');
          const tree = await chrome.bookmarks.getTree();
          const perms = await chrome.permissions.getAll();
          const localData = await chrome.storage.local.get(null);

          const allUrls = [];
          const folders = [];
          function collect(node, isRoot) {
            if (node.url) {
              allUrls.push(node.url);
            } else {
              if (!isRoot && node.title && node.id !== '0' && node.id !== '1' && node.id !== '2' && node.id !== '3') {
                folders.push(node.title);
              }
              for (const c of node.children || []) collect(c, false);
            }
          }
          for (const r of tree) collect(r, true);

          const loopbackUrls = allUrls.filter((u) => {
            try {
              const h = new URL(u).hostname.toLowerCase();
              return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
            } catch {
              return false;
            }
          });

          return {
            barFolders: barKids.filter((c) => !c.url).map((c) => c.title),
            barLooseCount: barKids.filter((c) => Boolean(c.url)).length,
            otherLooseCount: otherKids.filter((c) => Boolean(c.url)).length,
            allFolders: folders.sort(),
            allUrls: allUrls.sort(),
            loopbackUrls,
            optionalOrigins: perms.origins || [],
            localStorageKeys: Object.keys(localData || {})
          };
        })()`
      );
      return { extId, ...snapshot };
    }
  });

  if (verified.extId !== seeded.extId) {
    throw new Error(`Extension ID drifted between seed (${seeded.extId}) and verify (${verified.extId}).`);
  }
  if (verified.loopbackUrls.length > 0) {
    throw new Error(`Persisted profile unexpectedly contains loopback URLs: ${JSON.stringify(verified.loopbackUrls)}`);
  }
  if (verified.optionalOrigins.length > 0) {
    throw new Error(`Persisted profile unexpectedly has optional host grants: ${JSON.stringify(verified.optionalOrigins)}`);
  }
  if (
    verified.allUrls.length !== expected.expectedAllUrls.length ||
    verified.allUrls.some((u, i) => u !== expected.expectedAllUrls[i])
  ) {
    throw new Error(
      `Next-process seed persistence verification FAILED! Expected ${expected.expectedAllUrls.length} URLs, found ${verified.allUrls.length}.`
    );
  }
  if (
    verified.allFolders.length !== expected.expectedFolders.length ||
    verified.allFolders.some((f, i) => f !== expected.expectedFolders[i])
  ) {
    throw new Error(
      `Next-process folder verification FAILED! Expected ${JSON.stringify(expected.expectedFolders)}, found ${JSON.stringify(verified.allFolders)}.`
    );
  }
  if (verified.barLooseCount !== expected.expectedBarLooseCount) {
    throw new Error(`Expected ${expected.expectedBarLooseCount} loose Bookmarks Bar links, found ${verified.barLooseCount}.`);
  }

  return verified;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`Usage: node scripts/launch-brave-poc.mjs [options]

Options:
  --profile <dir>   Target Brave user-data-dir (default: ${opts.profileDir})
  --port <number>   Local loopback HTTP port for offline fixtures (default: 41731)
  --reset           Wipe and re-seed a kit-owned POC profile before launching
  --seed-only       Verify ZIP, stage extension, seed & verify persistence, then exit
  --brave <path>    Path to Brave Browser binary
  -h, --help        Show this help text`);
    process.exit(0);
  }

  // STEP 1: Validate ALL prerequisites BEFORE touching any target directory or lock
  if (!fs.existsSync(opts.braveBin)) {
    throw new Error(`Brave Browser not found at ${opts.braveBin}`);
  }
  const seed = loadSeedData();
  const seedSha256 = sha256File(SEED_PATH);
  const expectedSeed = flattenExpectedSeed(seed);
  if (expectedSeed.expectedAllUrls.length !== 19) {
    throw new Error(`Reviewed poc/seed.json must contain 19 URLs, found ${expectedSeed.expectedAllUrls.length}.`);
  }

  console.log('1) Verifying pinned release ZIP SHA-256 and 18 runtime files...');
  const staged = stageAndVerifyReleaseZip(ZIP_PATH);
  let profileLock = null;
  let fixtureSrv = null;

  try {
    console.log(
      `   ✓ Pinned ZIP SHA-256 matched: ${staged.zipSha256}\n` +
      `   ✓ Verified ${staged.fileCount}/${EXPECTED_RUNTIME_FILES.length} runtime files in archive`
    );

    // STEP 2: Validate target path safety, ownership, and acquire exclusive lock
    const canonicalDir = assertSafeProfilePath(opts.profileDir);
    const plan = classifyProfileTarget(opts.profileDir, opts.reset, seedSha256);
    checkBraveSingletonLock(opts.profileDir);
    profileLock = acquireProfileLock(canonicalDir, opts.port);
    // Re-check Brave SingletonLock after acquiring launcher lock
    checkBraveSingletonLock(opts.profileDir);

    const extDir = path.join(opts.profileDir, '_extension_unpacked');
    const markerPath = path.join(opts.profileDir, MARKER_FILENAME);
    let profileMeta = plan.marker;

    if (plan.action === 'create' || plan.action === 'reset') {
      if (plan.action === 'reset') {
        console.log(`2) Resetting kit-owned POC profile at ${opts.profileDir}...`);
        // Remove contents inside verified kit-owned directory (already staged & locked)
        for (const entry of fs.readdirSync(opts.profileDir)) {
          fs.rmSync(path.join(opts.profileDir, entry), { recursive: true, force: true });
        }
      } else {
        console.log(`2) Initializing fresh pre-demo POC profile at ${opts.profileDir}...`);
        fs.mkdirSync(opts.profileDir, { recursive: true });
      }

      // Write provisional ownership marker immediately so even an interrupted seed is clearly owned by this kit
      fs.writeFileSync(
        markerPath,
        JSON.stringify({ format: MARKER_FORMAT, owner: MARKER_OWNER, status: 'seeding' }, null, 2)
      );

      const syncRes = syncUnpackedFromStage(extDir, staged.stageDir);
      console.log(
        `   ✓ Staged and verified ${EXPECTED_RUNTIME_FILES.length}/${EXPECTED_RUNTIME_FILES.length} unpacked files byte-for-byte` +
        (syncRes.reextracted ? ' (freshly copied)' : ' (matched)')
      );

      const verified = await seedAndVerifyPersistence({
        braveBin: opts.braveBin,
        profileDir: opts.profileDir,
        extDir,
        seed
      });

      profileMeta = {
        format: MARKER_FORMAT,
        owner: MARKER_OWNER,
        status: 'ready',
        zipSha256: staged.zipSha256,
        seedSha256,
        extId: verified.extId,
        seededUrlCount: verified.allUrls.length,
        verifiedAt: new Date().toISOString()
      };
      fs.writeFileSync(markerPath, JSON.stringify(profileMeta, null, 2));

      console.log(
        `   ✓ Extension ID: ${verified.extId}\n` +
        `   ✓ Next-process persistence verified: ${verified.allUrls.length}/19 bookmarks (${verified.barLooseCount} loose on Bar, ${verified.otherLooseCount} in Other)\n` +
        `   ✓ Folders: ${verified.barFolders.join(', ')} (plus Dev / Rust)\n` +
        `   ✓ Pre-saved fixture URLs: 0 · Optional host grants: 0`
      );
    } else {
      const syncRes = syncUnpackedFromStage(extDir, staged.stageDir);
      console.log(
        `2) Reusing verified kit-owned POC profile at ${opts.profileDir} (pass --reset for a fresh pre-demo seed).\n` +
        `   ✓ Verified ${EXPECTED_RUNTIME_FILES.length}/${EXPECTED_RUNTIME_FILES.length} unpacked files byte-for-byte` +
        (syncRes.reextracted ? ' (repaired from verified ZIP)' : ' (matched)')
      );
    }

    if (opts.seedOnly) {
      console.log('✓ Seed-only mode complete and verified.');
      return;
    }

    // STEP 3: Start dual-stack loopback fixture server and verify every advertised URL + nonce
    console.log(`3) Starting dual-stack loopback POC fixture server on port ${opts.port}...`);
    fixtureSrv = await startFixtureServer(opts.port);
    profileLock.updatePort(fixtureSrv.port);
    console.log(
      `   ✓ Fixture server verified ready (127.0.0.1${fixtureSrv.ipv6Bound ? ' + ::1' : ''}, nonce checked):\n` +
      `     • Demo Guide:       ${fixtureSrv.urls.guide}\n` +
      `     • Rust Fixture:     ${fixtureSrv.urls.rust}\n` +
      `     • Espresso Fixture: ${fixtureSrv.urls.espresso}\n` +
      `     • Passkeys Fixture: ${fixtureSrv.urls.passkeys}`
    );

    // STEP 4: Launch visible Brave Desktop (4 clean fixture tabs, no DevTools listener, no bypasses)
    console.log('4) Launching visible Brave Desktop (no DevTools listener, no permission bypass)...');
    const braveProc = spawn(
      opts.braveBin,
      [
        `--user-data-dir=${opts.profileDir}`,
        `--disable-extensions-except=${extDir}`,
        `--load-extension=${extDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        fixtureSrv.urls.guide,
        fixtureSrv.urls.rust,
        fixtureSrv.urls.espresso,
        fixtureSrv.urls.passkeys
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );

    await new Promise((resolve, reject) => {
      braveProc.once('spawn', resolve);
      braveProc.once('error', reject);
    });

    let earlyExit = null;
    braveProc.once('exit', (code, signal) => {
      earlyExit = { code, signal };
    });

    braveProc.stderr.on('data', (chunk) => {
      const line = chunk.toString('utf8');
      if (/FATAL|ERROR:.*extension|Check failed/i.test(line)) {
        process.stderr.write(`[brave] ${line}`);
      }
    });

    // Brief startup stability check so an instant Brave exit never prints a false "Ready!"
    await new Promise((r) => setTimeout(r, 600));
    if (earlyExit) {
      throw new Error(
        `Brave exited immediately after launch (code=${earlyExit.code}, signal=${earlyExit.signal}). ` +
        `Check if another Brave instance is using ${opts.profileDir}.`
      );
    }

    console.log('\n✓ Brave Desktop POC is live and ready!');
    console.log(`  • Profile:  ${opts.profileDir}`);
    console.log(`  • Shortcut: Option+Shift+D on any fixture tab to open Bookmark Pilot`);
    console.log(`  • Bookmark Manager: open from Brave menu -> Bookmarks -> Bookmark Manager (Option+Command+B)`);
    if (profileMeta?.extId) {
      console.log(`  • Optional local Ollama CORS origin:\n      OLLAMA_ORIGINS="chrome-extension://${profileMeta.extId}" ollama serve`);
    }
    console.log('  • Keep this terminal open while demoing so local offline fixtures stay served (Ctrl+C to stop).\n');

    await new Promise((resolve) => {
      const onSig = () => resolve();
      process.once('SIGINT', onSig);
      process.once('SIGTERM', onSig);
      braveProc.once('exit', (code) => {
        console.log(`Brave exited (code ${code ?? 0}); stopping local fixture server.`);
        resolve();
      });
    });
  } finally {
    staged.cleanup();
    if (fixtureSrv) await fixtureSrv.close();
    profileLock?.release();
  }
}

main().catch((err) => {
  console.error(`POC launcher failed: ${err.message}`);
  process.exit(1);
});
