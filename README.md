# Bookmark Pilot — Smart Bookmarks for Brave

A Manifest V3 extension that suggests the best bookmark folder and a clean title as you save pages — **zero developer servers**, **zero telemetry**, and **zero install-time host permissions**.

> **Scope note:** Because browser extensions cannot modify Brave's built-in `Cmd+D` bookmark bubble, Bookmark Pilot provides a fast keyboard-driven save dialog (`Option+Shift+D` / `Alt+Shift+D` or toolbar click) that can validate the smart-bookmarking UX today before any native Brave implementation.

## Key Features

- **Built-in multilingual browser engine (zero setup):** Ranks writable bookmark folders locally (about 25 ms for 2,000 bookmarks and 80 ms for 10,000 — the full cold suggestion pipeline on an Apple M4, measured with `npm run bench`; browser API time is extra) using folder paths, all saved bookmarks, contiguous-phrase matching, Unicode/CJK/emoji tokenization, expanded public-suffix domain affinity, and deliberate non-private domain habits.
- **Exact-URL & merge-safe editing:** Matches exact serialized URLs when editing, moving, or removing bookmarks (distinct `#hash` routes or query strings are never conflated), preserves unrelated concurrent edits while warning on same-field conflicts, and re-verifies tab URL drift or closed tabs before writing.
- **Predictable defaults & keyboard workflow:** Only pre-selects a top folder when it exceeds both the confidence threshold (`72%`) and a clear top-2 margin; never shifts your selection once you start interacting, and freezes focused new-folder chips if a local model responds late.
- **Loose-bookmark clustering & offline new-folder ideas:** Proposes new topic folders when no subfolder matches well. Every writable loose bookmark in the same root folder is checked against the page, and related ones are offered in an opt-in checklist. Matching can still miss a related group when the page carries extra words such as a site or product-model name. Undo is crash-safe (a SHA-256-hashed session journal), restores original positions, and removes the folder and page bookmark it created only while they are unchanged.
- **Private window isolation:** Never writes domain habits, last-used folder IDs, or session Undo/review records from Private windows to extension storage, and never forwards Private tab content to local model servers. A bookmark you choose to save in a Private window is kept by Brave like any other. Brave's Tor windows are Private windows too, but they have not been tested separately.
- **Optional user-managed local model server:** Opt in via Settings to connect a loopback HTTP server (`http://localhost` or `http://127.0.0.1` — Ollama, LM Studio, or llama.cpp) with `redirect: 'error'`, canonical model verification blocking cloud-routed (`:cloud` / `remote_host`) and unknown aliases, embedded URI/path scrubbing, live mid-flight consent abort/re-check, port-based abort on popup close, and a strict complete-schema synthetic JSON probe.

## Load Unpacked in Brave

1. Open `brave://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this folder (`bookmark-pilot`).
4. Pin **Bookmark Pilot** or press **`Option+Shift+D`** (macOS) / **`Alt+Shift+D`** (Windows/Linux). Customize anytime at `brave://extensions/shortcuts`.

## Optional Local Ollama Setup

Bookmark Pilot works out of the box with its built-in browser engine and zero host permissions. To opt into a local Ollama server:

1. Pull a compact local chat model:
   ```sh
   ollama pull llama3.2:3b
   ```
2. If Ollama returns HTTP 403, allow **only** this extension's specific origin (copy the exact pre-filled command from **Bookmark Pilot → Settings**; never set `OLLAMA_ORIGINS="*"`, which exposes Ollama to arbitrary websites):
   ```sh
   launchctl setenv OLLAMA_ORIGINS "chrome-extension://<your-extension-id>"
   ```
   Restart the Ollama app.
3. Open **Bookmark Pilot → Settings**, click **Test & verify model** (runs a synthetic JSON check with zero user data), then select **Built-in engine + optional local server refinement** and click **Save Settings**.

## Development

### Requirements

- **Node.js 24.5 or newer.** The tests run the real popup and service-worker code against Node's built-in Web Locks (`navigator.locks`), added in 24.5. On older versions `npm test` stops with a clear message. There are no dependencies, so no `npm install` is needed.
- **For `npm run test:browser`:** Brave, found automatically in its usual macOS and Linux install paths; otherwise set `BRAVE_BIN`. CI runs it in [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/) through `CHROME_BIN`, because Brave isn't preinstalled on GitHub's runners.
- **For `npm run assets`:** macOS (it resizes with `sips`) and Brave.
- **For `npm run package` and `npm run check:zip`:** the `zip` and `unzip` commands, preinstalled on macOS and most Linux distributions. On Windows, use WSL.
- **For the demo kit** (`node scripts/launch-brave-poc.mjs`): Brave. Set `BRAVE_BIN` if it isn't in `/Applications`.

### Changing code in `src/`

The release ZIP in `dist/` is committed, and the demo kit pins its SHA-256. `zip` stores file times, so the same source rebuilt on another machine gets a different hash. After changing anything in `src/`, `icons/` or `manifest.json`:

1. Run `npm run package`.
2. Run `npm run check:zip`. It prints the new ZIP's SHA-256; copy it into `EXPECTED_RELEASE_ZIP_SHA256` in `scripts/launch-brave-poc.mjs`.
3. Commit the source change, the ZIP and the pin together. `npm run check:zip` passes again once they match.

### Continuous integration

GitHub Actions ([`.github/workflows/ci.yml`](./.github/workflows/ci.yml)) runs on every push to `main` and every pull request:

- `npm test` on Node 24 and 26;
- the strict release gate (`npm run audit:release`);
- `npm run check:zip`;
- `npm run test:browser` in headless Chrome for Testing.

## Scripts & Publishing Workflow

- `npm test` — Run all unit, security, multilingual, and 10k-scale performance regression tests.
- `npm run test:browser` — Load the unpacked extension into headless Brave and check what unit tests cannot: the popup and Settings load under the real extension CSP without errors, Web Locks and session storage are shared between pages and the service worker (and a closed page releases its locks), bookmark move/index behaviour matches what Undo relies on, and the real popup can Organize and Undo against a local page (keeping a folder you renamed or moved). Also checks rendered-only page extraction, the 500-site cap in real storage, keyboard focus near the pinned Save row, and the 12 px type floor. Uses a throwaway profile.
- `npm run check:zip` — Check that the committed release ZIP holds exactly `manifest.json`, `icons/` and `src/`, byte for byte, and that its SHA-256 matches the demo kit's pin.
- `npm run bench` — Time the built-in suggestion pipeline cold (a fresh process per run, like each popup open) on synthetic 2,000 / 10,000 / 30,000-bookmark libraries. Add `--runs N` or `--sizes 5000,20000` to change it.
- `npm run audit` — Run the draft pre-publish audit (warns on remaining contact/URL placeholders).
- `npm run audit:release` — Run the strict release gate (fails non-zero if any placeholders remain).
- `npm run package` — Run tests + draft audit and build `dist/bookmark-pilot-v1.0.0.zip`.
- `npm run package:release` — Run tests + strict release gate and build `dist/bookmark-pilot-v1.0.0.zip`.
- `npm run icons` / `npm run assets` — Regenerate PNG icons, and the 1280×800 / 440×280 store graphics by running the real popup and Settings pages in headless Brave with sample data.

See [`CHROMEWEBSTORE.md`](./CHROMEWEBSTORE.md) and [`PRIVACY.md`](./PRIVACY.md) / [`docs/privacy.html`](./docs/privacy.html).
