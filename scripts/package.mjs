#!/usr/bin/env node
/**
 * Production Pre-Publish Audit & Chrome Web Store Packaging Script.
 *
 * Usage:
 *   node scripts/package.mjs                  -> Draft audit + builds clean ZIP
 *   node scripts/package.mjs --audit          -> Draft audit only
 *   node scripts/package.mjs --release        -> Strict release gate (fails on placeholders) + ZIP
 *   node scripts/package.mjs --audit --release -> Strict release gate only
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import './check-node.mjs';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
const AUDIT_ONLY = process.argv.includes('--audit');
const STRICT_RELEASE = process.argv.includes('--release');

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < sig.length; i++) {
    if (buf[i] !== sig[i]) {
      throw new Error(`${filePath} is not a valid PNG file`);
    }
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20)
  };
}

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

const errors = [];
const warnings = [];
const checks = [];

function check(label, condition, failMsg) {
  if (condition) {
    checks.push(`  ✓ ${label}`);
  } else {
    errors.push(`  ✗ ${label}: ${failMsg}`);
  }
}

// 1. Run unit & regression tests first
console.log('1) Running unit, security, and regression test suite...');
execFileSync('node', ['--test', 'tests/*.test.mjs'], {
  cwd: PROJECT_ROOT,
  stdio: 'inherit'
});

// 2. Manifest V3 & CWS policy checks
console.log(`\n2) Running Chrome Web Store pre-publish audit (${STRICT_RELEASE ? 'STRICT RELEASE' : 'DRAFT'} mode)...`);
const manifestPath = path.join(PROJECT_ROOT, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

check('manifest_version is 3', manifest.manifest_version === 3, `got ${manifest.manifest_version}`);
check(
  'minimum_chrome_version >= 127',
  Number(manifest.minimum_chrome_version) >= 127,
  `got ${manifest.minimum_chrome_version}`
);
check('incognito mode explicitly declared', manifest.incognito === 'spanning', `got ${manifest.incognito}`);
check(
  'manifest description <= 132 chars',
  typeof manifest.description === 'string' && manifest.description.length > 0 && manifest.description.length <= 132,
  `length is ${manifest.description?.length}`
);
check(
  'No install-time host_permissions',
  !manifest.host_permissions || manifest.host_permissions.length === 0,
  `found install-time host_permissions: ${JSON.stringify(manifest.host_permissions)}`
);
check(
  'Minimal permissions (no tabs, history, notifications, alarms, or <all_urls>)',
  !(manifest.permissions || []).some((p) => ['tabs', 'history', 'notifications', 'alarms', '<all_urls>'].includes(p)),
  `found disallowed permission in ${JSON.stringify(manifest.permissions)}`
);
check(
  'optional_host_permissions restricted to HTTP loopback only',
  (manifest.optional_host_permissions || []).every((p) =>
    /^http:\/\/(localhost|127\.0\.0\.1)\/\*$/.test(p)
  ),
  `non-loopback optional host found: ${JSON.stringify(manifest.optional_host_permissions)}`
);
check(
  'extension_pages CSP scopes connect-src to self + loopback',
  typeof manifest.content_security_policy?.extension_pages === 'string' &&
    manifest.content_security_policy.extension_pages.includes("connect-src 'self' http://localhost:* http://127.0.0.1:*"),
  `missing/invalid connect-src CSP`
);

// Verify icons
for (const [sizeStr, relPath] of Object.entries(manifest.icons || {})) {
  const expected = Number(sizeStr);
  const full = path.join(PROJECT_ROOT, relPath);
  if (!fs.existsSync(full)) {
    errors.push(`  ✗ Missing icon file: ${relPath}`);
    continue;
  }
  const { width, height } = readPngDimensions(full);
  check(
    `Icon ${relPath} matches ${expected}x${expected}`,
    width === expected && height === expected,
    `actual ${width}x${height}`
  );
}

// Verify [hidden] CSS rule exists
const themeCss = fs.readFileSync(path.join(PROJECT_ROOT, 'src/shared/theme.css'), 'utf8');
check(
  '[hidden] CSS rule enforces display: none !important',
  /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/i.test(themeCss),
  'missing [hidden] { display: none !important; } in theme.css'
);

// Verify code hygiene in src/
const srcFiles = walkFiles(path.join(PROJECT_ROOT, 'src'));
let cspClean = true;
let asyncClean = true;
let remoteFetchClean = true;
let noWildcardOllama = true;

for (const file of srcFiles) {
  const rel = path.relative(PROJECT_ROOT, file);
  const text = fs.readFileSync(file, 'utf8');
  if (file.endsWith('.html')) {
    if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(text) || /\son[a-z]+\s*=/i.test(text)) {
      cspClean = false;
      errors.push(`  ✗ CSP violation in ${rel}`);
    }
  }
  if (file.endsWith('.js')) {
    if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(text)) {
      cspClean = false;
      errors.push(`  ✗ Dynamic code execution found in ${rel}`);
    }
    if (/\.then\s*\(/.test(text)) {
      asyncClean = false;
      errors.push(`  ✗ .then() chain found in ${rel}`);
    }
    if (/fetch\s*\(\s*['"`]https?:\/\/(?!localhost|127\.0\.0\.1)/i.test(text)) {
      remoteFetchClean = false;
      errors.push(`  ✗ Hardcoded remote fetch URL found in ${rel}`);
    }
  }
  if (/OLLAMA_ORIGINS="\*"/.test(text)) {
    noWildcardOllama = false;
    errors.push(`  ✗ Wildcard OLLAMA_ORIGINS="*" found in ${rel}`);
  }
}

check('Strict MV3 CSP compliance (zero eval / inline scripts / inline handlers)', cspClean, 'CSP issue detected');
check('Async/await style compliance (zero .then chains)', asyncClean, '.then chain detected');
check('Zero external remote fetch URLs', remoteFetchClean, 'Remote fetch detected');
check('No wildcard OLLAMA_ORIGINS="*" recommendations', noWildcardOllama, 'Wildcard OLLAMA_ORIGINS found');

// Cross-check every document.getElementById('...') in popup.js & options.js against popup.html & options.html,
// AND verify submit button wiring inside <form> elements so changing type="submit" -> type="button" fails the build.
function verifyFormAndDomWiring(htmlText, jsText, htmlLabel, jsLabel, formId, submitBtnId) {
  const localErrors = [];
  const htmlIds = new Set();
  for (const m of htmlText.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)) {
    htmlIds.add(m[1]);
  }
  for (const m of jsText.matchAll(/\bdocument\.getElementById\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (!htmlIds.has(m[1])) {
      localErrors.push(`${jsLabel} references missing #${m[1]} (not in ${htmlLabel})`);
    }
  }

  const formMatch = htmlText.match(
    new RegExp(`<form\\b[^>]*\\bid\\s*=\\s*["']${formId}["'][^>]*>([\\s\\S]*?)<\\/form>`, 'i')
  );
  if (!formMatch) {
    localErrors.push(`${htmlLabel} is missing <form id="${formId}">`);
  } else {
    const formInner = formMatch[1];
    const btnMatch = formInner.match(
      new RegExp(`<button\\b[^>]*\\bid\\s*=\\s*["']${submitBtnId}["'][^>]*>`, 'i')
    );
    if (!btnMatch) {
      localErrors.push(`${htmlLabel} is missing <button id="${submitBtnId}"> inside <form id="${formId}">`);
    } else if (!/\btype\s*=\s*["']submit["']/i.test(btnMatch[0])) {
      localErrors.push(`${htmlLabel} #${submitBtnId} inside #${formId} must have type="submit"`);
    }
  }

  if (!/el\.form\.addEventListener\s*\(\s*['"]submit['"]/.test(jsText)) {
    localErrors.push(`${jsLabel} is missing el.form.addEventListener('submit', ...)`);
  }
  return localErrors;
}

const domErrors = [
  ...verifyFormAndDomWiring(
    fs.readFileSync(path.join(PROJECT_ROOT, 'src/popup/popup.html'), 'utf8'),
    fs.readFileSync(path.join(PROJECT_ROOT, 'src/popup/popup.js'), 'utf8'),
    'src/popup/popup.html',
    'src/popup/popup.js',
    'bookmark-form',
    'save-btn'
  ),
  ...verifyFormAndDomWiring(
    fs.readFileSync(path.join(PROJECT_ROOT, 'src/options/options.html'), 'utf8'),
    fs.readFileSync(path.join(PROJECT_ROOT, 'src/options/options.js'), 'utf8'),
    'src/options/options.html',
    'src/options/options.js',
    'settings-form',
    'save-settings-btn'
  )
];
check(
  'All popup.js and options.js getElementById() references and form type="submit" wiring are valid',
  domErrors.length === 0,
  domErrors.join('; ')
);

// Verify CHROMEWEBSTORE.md, PRIVACY.md, docs/privacy.html
const cwsPath = path.join(PROJECT_ROOT, 'CHROMEWEBSTORE.md');
const privacyMdPath = path.join(PROJECT_ROOT, 'PRIVACY.md');
const privacyHtmlPath = path.join(PROJECT_ROOT, 'docs/privacy.html');

check('CHROMEWEBSTORE.md exists', fs.existsSync(cwsPath), 'missing CHROMEWEBSTORE.md');
check('PRIVACY.md exists', fs.existsSync(privacyMdPath), 'missing PRIVACY.md');
check('docs/privacy.html exists (GitHub Pages ready)', fs.existsSync(privacyHtmlPath), 'missing docs/privacy.html');

const placeholderRe = /\[REPLACE WITH|<your-github-username>|<your-repo>/;

if (fs.existsSync(cwsPath)) {
  const cwsText = fs.readFileSync(cwsPath, 'utf8');
  const nameMatch = cwsText.match(/\*\*Extension Name\*\* \[REQUIRED\]\s*\n([^\n]+)/);
  const listedName = nameMatch?.[1]?.trim();
  check(
    'CHROMEWEBSTORE.md name matches manifest.json',
    listedName === manifest.name,
    `listed "${listedName}" vs manifest "${manifest.name}"`
  );

  if (placeholderRe.test(cwsText)) {
    const msg = 'CHROMEWEBSTORE.md still contains placeholder Publisher/Contact/Privacy URL fields.';
    if (STRICT_RELEASE) errors.push(`  ✗ Release gate: ${msg}`);
    else warnings.push(`  ! ${msg} (Run npm run package:release once filled to enforce strict release gate.)`);
  }
}

if (fs.existsSync(privacyMdPath) && fs.existsSync(privacyHtmlPath)) {
  const privMd = fs.readFileSync(privacyMdPath, 'utf8');
  const privHtml = fs.readFileSync(privacyHtmlPath, 'utf8');
  check(
    'Privacy policies include Chrome Web Store Limited Use disclosure',
    /Limited Use/i.test(privMd) && /Limited Use/i.test(privHtml),
    'Missing Limited Use disclosure in PRIVACY.md or docs/privacy.html'
  );
  if (placeholderRe.test(privMd) || placeholderRe.test(privHtml)) {
    const msg = 'PRIVACY.md / docs/privacy.html contain a contact placeholder.';
    if (STRICT_RELEASE) errors.push(`  ✗ Release gate: ${msg}`);
    else warnings.push(`  ! ${msg}`);
  }
}

// Pages site (docs/): every relative link and image resolves, and the home page links to the
// privacy policy. A broken privacy link once passed this audit.
{
  const docsDir = path.join(PROJECT_ROOT, 'docs');
  const brokenDocLinks = [];
  for (const file of fs.readdirSync(docsDir).filter((f) => f.endsWith('.html'))) {
    const html = fs.readFileSync(path.join(docsDir, file), 'utf8');
    for (const m of html.matchAll(/\b(?:href|src)="([^"]*)"/g)) {
      const target = m[1].split(/[?#]/)[0];
      if (!target || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) continue; // absolute URLs: not checked offline
      if (!fs.existsSync(path.join(docsDir, target))) brokenDocLinks.push(`${file} -> ${m[1]}`);
    }
  }
  const indexPath = path.join(docsDir, 'index.html');
  const homeLinksPrivacy =
    fs.existsSync(indexPath) && /\bhref="privacy\.html"/.test(fs.readFileSync(indexPath, 'utf8'));
  check(
    'Pages site links resolve and the home page links to the privacy policy',
    brokenDocLinks.length === 0 && homeLinksPrivacy,
    brokenDocLinks.length ? `broken: ${brokenDocLinks.join(', ')}` : 'docs/index.html does not link to privacy.html'
  );
}

// Verify store assets dimensions
const expectedAssets = [
  { file: 'store-assets/screenshot-1-suggestions-1280x800.png', w: 1280, h: 800 },
  { file: 'store-assets/screenshot-2-cluster-new-folder-1280x800.png', w: 1280, h: 800 },
  { file: 'store-assets/screenshot-3-settings-1280x800.png', w: 1280, h: 800 },
  { file: 'store-assets/promo-small-440x280.png', w: 440, h: 280 }
];

for (const asset of expectedAssets) {
  const full = path.join(PROJECT_ROOT, asset.file);
  if (!fs.existsSync(full)) {
    errors.push(`  ✗ Missing store asset: ${asset.file}`);
  } else {
    const { width, height } = readPngDimensions(full);
    check(
      `Store asset ${asset.file} matches ${asset.w}x${asset.h}`,
      width === asset.w && height === asset.h,
      `actual ${width}x${height}`
    );
  }
}

console.log(checks.join('\n'));

if (warnings.length > 0) {
  console.log('\nDraft-mode pre-submission reminders:');
  console.log(warnings.join('\n'));
}

if (errors.length > 0) {
  console.error('\nAudit FAILED:');
  console.error(errors.join('\n'));
  process.exit(1);
}

console.log(`\nAudit PASSED (${STRICT_RELEASE ? 'STRICT RELEASE' : 'DRAFT'} mode) with 0 blocking errors.`);

if (AUDIT_ONLY) {
  process.exit(0);
}

// 3. Build clean Chrome Web Store submission ZIP atomically via a temporary staged archive
// so a failed verification or smoke check NEVER overwrites a previously good ZIP in dist/.
console.log('\n3) Packaging clean Chrome Web Store submission ZIP (staged atomic build)...');
const distDir = path.join(PROJECT_ROOT, 'dist');
fs.mkdirSync(distDir, { recursive: true });
const zipName = `bookmark-pilot-v${manifest.version}.zip`;
const zipPath = path.join(distDir, zipName);
const stagedZipPath = path.join(distDir, `.${zipName}.tmp-${process.pid}`);
if (fs.existsSync(stagedZipPath)) fs.unlinkSync(stagedZipPath);

// 4. End-to-end packaged ZIP Save smoke check (extracts the staged ZIP to a temp directory,
// verifies form/submit wiring, edits title & selects a non-default folder, clicks #save-btn,
// and asserts chrome.bookmarks.create receives the exact URL, edited title, and selected parentId)
async function verifyPackagedSaveFlow(archivePath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-zip-smoke-'));
  try {
    execFileSync('unzip', ['-q', archivePath, '-d', tmpDir], { stdio: 'pipe' });

    const packagedPopupHtml = fs.readFileSync(path.join(tmpDir, 'src/popup/popup.html'), 'utf8');
    const packagedPopupJs = fs.readFileSync(path.join(tmpDir, 'src/popup/popup.js'), 'utf8');
    const packagedOptionsHtml = fs.readFileSync(path.join(tmpDir, 'src/options/options.html'), 'utf8');
    const packagedOptionsJs = fs.readFileSync(path.join(tmpDir, 'src/options/options.js'), 'utf8');

    const zipWiringErrors = [
      ...verifyFormAndDomWiring(packagedPopupHtml, packagedPopupJs, 'zip:popup.html', 'zip:popup.js', 'bookmark-form', 'save-btn'),
      ...verifyFormAndDomWiring(packagedOptionsHtml, packagedOptionsJs, 'zip:options.html', 'zip:options.js', 'settings-form', 'save-settings-btn')
    ];
    if (zipWiringErrors.length > 0) {
      throw new Error(`Packaged ZIP form/DOM check failed: ${zipWiringErrors.join('; ')}`);
    }

    const formMatch = packagedPopupHtml.match(/<form\b[^>]*\bid\s*=\s*["']bookmark-form["'][^>]*>([\s\S]*?)<\/form>/i);
    const formInner = formMatch ? formMatch[1] : '';
    const idsInForm = new Set();
    for (const m of formInner.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)) {
      idsInForm.add(m[1]);
    }

    const elementsById = new Map();
    const makeFakeEl = (id, tagName, typeAttr = '') => {
      const listeners = new Map();
      const children = [];
      const attrs = new Map();
      const elObj = {
        id,
        tagName: tagName.toUpperCase(),
        type: typeAttr,
        value: '',
        hidden: false,
        disabled: false,
        checked: false,
        textContent: '',
        className: '',
        dataset: {},
        classList: { add() {}, remove() {}, toggle() {} },
        get childElementCount() { return children.length; },
        appendChild(c) { children.push(c); return c; },
        remove() {},
        setAttribute(k, v) { attrs.set(k, String(v)); },
        removeAttribute(k) { attrs.delete(k); },
        getAttribute(k) { return attrs.get(k) ?? null; },
        querySelector() { return makeFakeEl('', 'span'); },
        querySelectorAll() { return []; },
        contains() { return false; },
        focus() {},
        addEventListener(evt, fn) {
          const list = listeners.get(evt) || [];
          list.push(fn);
          listeners.set(evt, list);
        },
        dispatchEvent(evtObj) {
          const list = listeners.get(evtObj.type) || [];
          for (const fn of list) fn(evtObj);
        },
        requestSubmit() {
          elObj.dispatchEvent({ type: 'submit', preventDefault() {} });
        },
        click() {
          if (elObj.disabled) return;
          elObj.dispatchEvent({ type: 'click', preventDefault() {} });
          if (elObj.tagName === 'BUTTON' && elObj.type === 'submit' && idsInForm.has(elObj.id)) {
            elementsById.get('bookmark-form')?.requestSubmit();
          }
        }
      };
      return elObj;
    };

    for (const m of packagedPopupHtml.matchAll(/<([a-z0-9-]+)\b([^>]*)>/gi)) {
      const tag = m[1];
      const attrStr = m[2];
      const idMatch = attrStr.match(/\bid\s*=\s*["']([^"']+)["']/i);
      if (!idMatch) continue;
      const typeMatch = attrStr.match(/\btype\s*=\s*["']([^"']+)["']/i);
      const defaultType = tag.toLowerCase() === 'button' ? 'submit' : '';
      elementsById.set(idMatch[1], makeFakeEl(idMatch[1], tag, (typeMatch?.[1] || defaultType).toLowerCase()));
    }

    const docListeners = new Map();
    const createdBookmarks = [];
    const sampleTree = [
      {
        id: '0',
        title: '',
        children: [
          {
            id: '1',
            parentId: '0',
            folderType: 'bookmarks-bar',
            title: 'Bookmarks Bar',
            children: [
              {
                id: '11',
                parentId: '1',
                title: 'Rust',
                children: [
                  { id: '101', parentId: '11', title: 'Tokio Guide', url: 'https://docs.rs/tokio' }
                ]
              },
              {
                id: '12',
                parentId: '1',
                title: 'Backend',
                children: [
                  { id: '102', parentId: '12', title: 'HTTP Services', url: 'https://http.example/guide' }
                ]
              }
            ]
          }
        ]
      }
    ];

    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevChrome = globalThis.chrome;
    const prevSetTimeout = globalThis.setTimeout;
    const scheduledTimers = [];

    globalThis.setTimeout = (fn, ms, ...args) => {
      const id = prevSetTimeout(fn, ms, ...args);
      scheduledTimers.push(id);
      return id;
    };

    globalThis.document = {
      activeElement: null,
      getElementById: (id) => elementsById.get(id) || null,
      createElement: (tag) => makeFakeEl('', tag),
      addEventListener(evt, fn) {
        const list = docListeners.get(evt) || [];
        list.push(fn);
        docListeners.set(evt, list);
      }
    };
    globalThis.window = {
      location: { search: '' },
      addEventListener() {},
      close() {}
    };
    globalThis.chrome = {
      tabs: {
        async query() {
          return [{ id: 7, url: 'https://docs.rs/axum/latest/axum/', title: 'Axum Web Framework - Rust', incognito: false }];
        },
        async get(id) {
          return { id, url: 'https://docs.rs/axum/latest/axum/', title: 'Axum Web Framework - Rust', incognito: false };
        }
      },
      scripting: {
        async executeScript() {
          return [{ result: { capturedUrl: 'https://docs.rs/axum/latest/axum/', title: 'Axum Web Framework - Rust', description: 'Rust web framework', headings: ['Axum'], snippet: 'Async Rust HTTP', keywords: 'rust', siteName: 'docs.rs', isPdf: false } }];
        }
      },
      bookmarks: {
        async getTree() { return sampleTree; },
        async create(details) {
          const rec = { id: `new-${createdBookmarks.length + 1}`, ...details };
          createdBookmarks.push(rec);
          return rec;
        }
      },
      storage: {
        local: { async get() { return {}; }, async set() {}, async remove() {} },
        session: { async get() { return {}; }, async set() {} }
      },
      permissions: { async contains() { return false; } },
      runtime: { openOptionsPage() {} }
    };

    try {
      await import(`${pathToFileURL(path.join(tmpDir, 'src/popup/popup.js')).href}?smoke=${Date.now()}`);
      for (const fn of docListeners.get('DOMContentLoaded') || []) {
        await fn();
      }

      // Edit title AND explicitly choose a non-default folder ('12' Backend) before clicking Save
      const titleInput = elementsById.get('bookmark-title');
      const folderSelect = elementsById.get('folder-select');
      const saveBtn = elementsById.get('save-btn');
      if (!titleInput || !folderSelect || !saveBtn) {
        throw new Error('Packaged popup missing required form controls');
      }

      titleInput.value = 'Edited Axum Guide';
      titleInput.dispatchEvent({ type: 'input' });
      folderSelect.value = '12';
      folderSelect.dispatchEvent({ type: 'change' });

      saveBtn.click();
      await new Promise((r) => prevSetTimeout(r, 25));

      if (createdBookmarks.length !== 1) {
        throw new Error(`Packaged Save smoke check failed: expected 1 bookmark created, got ${createdBookmarks.length}`);
      }
      const saved = createdBookmarks[0];
      if (saved.url !== 'https://docs.rs/axum/latest/axum/') {
        throw new Error(`Packaged Save wrong URL: got "${saved.url}"`);
      }
      if (saved.title !== 'Edited Axum Guide') {
        throw new Error(`Packaged Save wrong edited title: expected "Edited Axum Guide", got "${saved.title}"`);
      }
      if (String(saved.parentId) !== '12') {
        throw new Error(`Packaged Save wrong destination folder: expected "12", got "${saved.parentId}"`);
      }
    } finally {
      for (const id of scheduledTimers) clearTimeout(id);
      globalThis.setTimeout = prevSetTimeout;
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      globalThis.chrome = prevChrome;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

let listing = '';
try {
  execFileSync(
    'zip',
    ['-r', '-X', stagedZipPath, 'manifest.json', 'icons', 'src', '-x', '*.DS_Store', '*Thumbs.db'],
    { cwd: PROJECT_ROOT, stdio: 'pipe' }
  );

  listing = execFileSync('unzip', ['-l', stagedZipPath], { encoding: 'utf8' });

  for (const forbidden of ['CHROMEWEBSTORE.md', 'README.md', 'PRIVACY.md', 'package.json', 'tests/', 'scripts/', 'store-assets/', 'docs/', '.git/']) {
    if (listing.includes(forbidden)) {
      throw new Error(`Forbidden file leaked into submission ZIP: ${forbidden}`);
    }
  }

  await verifyPackagedSaveFlow(stagedZipPath);
  fs.renameSync(stagedZipPath, zipPath);
} finally {
  if (fs.existsSync(stagedZipPath)) {
    fs.unlinkSync(stagedZipPath);
  }
}

const stat = fs.statSync(zipPath);
console.log('4) Packaged ZIP Save smoke check PASSED (verified edited title + selected folder "12" + atomic publish).\n');
console.log(`Created: ${zipPath} (${(stat.size / 1024).toFixed(1)} KB)\n`);
console.log(listing);
