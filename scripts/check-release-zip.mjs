#!/usr/bin/env node
/**
 * Checks that the committed release ZIP still matches the source and the demo kit's pin:
 *   1. dist/bookmark-pilot-v<version>.zip holds exactly manifest.json, icons/ and src/, byte for byte.
 *   2. Its SHA-256 equals EXPECTED_RELEASE_ZIP_SHA256 in scripts/launch-brave-poc.mjs.
 *
 * `zip` stores file times, so rebuilding the same source on another machine gives a different hash.
 * That is why the ZIP is committed, and why a source change needs a rebuild and a re-pin together.
 * Runs in CI on every push. Needs the `unzip` command.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const ZIP_REL = `dist/bookmark-pilot-v${manifest.version}.zip`;
const ZIP_PATH = path.join(ROOT, ZIP_REL);
const LAUNCHER_REL = 'scripts/launch-brave-poc.mjs';
const IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db']); // package.mjs excludes these too

const FIX_HINT =
  'To fix: run `npm run package`, set EXPECTED_RELEASE_ZIP_SHA256 in ' +
  `${LAUNCHER_REL} to the new ZIP's SHA-256, and commit the ZIP and the pin with your change.`;

function listFiles(rel) {
  const out = [];
  for (const entry of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
    if (IGNORED_NAMES.has(entry.name)) continue;
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) out.push(...listFiles(child));
    else out.push(child);
  }
  return out;
}

if (!fs.existsSync(ZIP_PATH)) {
  console.error(`✗ ${ZIP_REL} is missing.\n${FIX_HINT}`);
  process.exit(1);
}

const problems = [];

// 1. Same files, same bytes.
const expected = ['manifest.json', ...listFiles('icons'), ...listFiles('src')].sort();
const packed = execFileSync('unzip', ['-Z1', ZIP_PATH], { encoding: 'utf8' })
  .split('\n')
  .filter((name) => name && !name.endsWith('/'))
  .sort();
const packedSet = new Set(packed);
const expectedSet = new Set(expected);

for (const file of expected) {
  if (!packedSet.has(file)) problems.push(`missing from the ZIP: ${file}`);
}
for (const file of packed) {
  if (!expectedSet.has(file)) problems.push(`in the ZIP but not in the source: ${file}`);
}
for (const file of expected.filter((f) => packedSet.has(f))) {
  const inZip = execFileSync('unzip', ['-p', ZIP_PATH, file], { maxBuffer: 64 * 1024 * 1024 });
  if (!inZip.equals(fs.readFileSync(path.join(ROOT, file)))) {
    problems.push(`differs from the source: ${file}`);
  }
}

// 2. The demo kit's pin.
const sha256 = crypto.createHash('sha256').update(fs.readFileSync(ZIP_PATH)).digest('hex');
const launcherText = fs.readFileSync(path.join(ROOT, LAUNCHER_REL), 'utf8');
const pin = launcherText.match(/EXPECTED_RELEASE_ZIP_SHA256\s*=\s*'([0-9a-f]{64})'/)?.[1];
if (!pin) {
  problems.push(`could not find EXPECTED_RELEASE_ZIP_SHA256 in ${LAUNCHER_REL}`);
} else if (pin !== sha256) {
  problems.push(`${LAUNCHER_REL} pins ${pin}, but the ZIP's SHA-256 is ${sha256}`);
}

if (problems.length > 0) {
  console.error(`✗ ${ZIP_REL} is out of date:`);
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error(FIX_HINT);
  process.exit(1);
}

console.log(
  `✓ ${ZIP_REL} matches the source (${expected.length} files, byte for byte) ` +
  `and the demo kit's pin (${sha256.slice(0, 8)}…).`
);
