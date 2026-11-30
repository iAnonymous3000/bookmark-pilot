# Bookmark Pilot — Smart Bookmarks for Brave & Chromium

A Manifest V3 extension that suggests the best bookmark folder and a clean title as you save pages — **zero developer servers**, **zero telemetry**, and **zero install-time host permissions**.

> **Scope note:** Because browser extensions cannot modify Brave/Chrome's built-in `Cmd+D` bookmark bubble, Bookmark Pilot provides a fast keyboard-driven save dialog (`Option+Shift+D` / `Alt+Shift+D` or toolbar click) that can validate the smart-bookmarking UX today before any native browser implementation.

## Key Features

- **Built-in multilingual browser engine (zero setup):** Ranks writable bookmark folders locally (about 25 ms for 2,000 bookmarks and 80 ms for 10,000 — the full cold suggestion pipeline on an Apple M4, measured with `npm run bench`; browser API time is extra) using folder paths, all saved bookmarks, contiguous-phrase matching, Unicode/CJK/emoji tokenization, expanded public-suffix domain affinity, and deliberate non-private domain habits.
- **Exact-URL & merge-safe editing:** Matches exact serialized URLs when editing, moving, or removing bookmarks (distinct `#hash` routes or query strings are never conflated), preserves unrelated concurrent edits while warning on same-field conflicts, and re-verifies tab URL drift or closed tabs before writing.
- **Predictable defaults & keyboard workflow:** Only pre-selects a top folder when it exceeds both the confidence threshold (`72%`) and a clear top-2 margin; never shifts your selection once you start interacting, and freezes focused new-folder chips if a local model responds late.
- **Full-recall loose-bookmark clustering & offline new-folder ideas:** Proposes new topic folders when no subfolder matches well, and scans all writable loose bookmarks inside the same root folder with an opt-in checklist and crash-safe SHA-256-hashed session Undo support.
- **Private / Tor window isolation:** Never writes domain habits, last-used folder IDs, or session Undo/review records from Private windows to extension storage, and never forwards Private tab content to local model servers.
- **Optional user-managed local model server:** Opt in via Settings to connect a loopback HTTP server (`http://localhost` or `http://127.0.0.1` — Ollama, LM Studio, or llama.cpp) with `redirect: 'error'`, canonical model verification blocking cloud-routed (`:cloud` / `remote_host`) and unknown aliases, embedded URI/path scrubbing, live mid-flight consent abort/re-check, port-based abort on popup close, and a strict complete-schema synthetic JSON probe.

## Load Unpacked in Brave / Chrome

1. Open `brave://extensions` (or `chrome://extensions`).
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

## Scripts & Publishing Workflow

- `npm test` — Run all unit, security, multilingual, and 10k-scale performance regression tests.
- `npm run test:browser` — Load the unpacked extension into headless Brave (or Chrome) and check what unit tests cannot: the popup and Settings load under the real extension CSP without errors, Web Locks and session storage are shared between pages and the service worker (and a closed page releases its locks), and bookmark move/index behaviour matches what Undo relies on. Uses a throwaway profile.
- `npm run bench` — Time the built-in suggestion pipeline cold (a fresh process per run, like each popup open) on synthetic 2,000 / 10,000 / 30,000-bookmark libraries. Add `--runs N` or `--sizes 5000,20000` to change it.
- `npm run audit` — Run the draft pre-publish audit (warns on remaining contact/URL placeholders).
- `npm run audit:release` — Run the strict release gate (fails non-zero if any placeholders remain).
- `npm run package` — Run tests + draft audit and build `dist/bookmark-pilot-v1.0.0.zip`.
- `npm run package:release` — Run tests + strict release gate and build `dist/bookmark-pilot-v1.0.0.zip`.
- `npm run icons` / `npm run assets` — Regenerate PNG icons, and the 1280×800 / 440×280 store graphics by running the real popup and Settings pages in headless Brave (or Chrome) with sample data.

See [`CHROMEWEBSTORE.md`](./CHROMEWEBSTORE.md) and [`PRIVACY.md`](./PRIVACY.md) / [`docs/privacy.html`](./docs/privacy.html).
