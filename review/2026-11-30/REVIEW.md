# Bookmark Pilot v1.0.0 — Adversarial Review

**Date:** 2026-11-30 · **Target:** `bookmark-pilot/` (project root) · **Build reviewed:** `dist/bookmark-pilot-v1.0.0.zip` (SHA-256 `6ec72007…984da`; current rebuild, after the fixes, the UI redesign and the independent pre-ship review, is `c948e12c…a4e0`; see Fix status)

## Fix status (updated 2026-11-30)

All 14 findings have fixes, and finding 5 (docs only) lets the strict release gate pass.

> **Correction, later on 2026-11-30.** An independent pre-ship review, run in real Brave, showed that this report overstated what was verified:
> - **Finding 11:** the original fix only worked with the Node test fake. Real browser storage returns keys sorted, so the 500-site cap still evicted recently used sites. It is now fixed with an explicit per-site use-order counter, checked in real Brave.
> - **Further issues:** that review found four more release blockers (P1) and several smaller issues that these fixes and tests missed. See "Independent pre-ship review" below.
> - **"Fixed" in this report** means fixed in the behaviour these tests exercise, mostly in Node. It does not mean verified in every Brave scenario. Regression tests are in `tests/review-2026-11-30.test.mjs`, using the harness in `tests/helpers/popup-harness.mjs`. Service-worker behaviour tests are in `tests/service-worker.test.mjs`, using `tests/helpers/sw-harness.mjs`.

- For findings 1–4, **8 of the 9 original new tests fail** when run against the original shipped source. The ninth is a backward-compatibility test that passes on both versions.
- For 10, 11 and 13, the three added tests fail against the intermediate build (`28cf52df…`) and pass now.

| # | Fix |
|---|---|
| 1 | Labels map internal terms back to the words they came from: "Hiking Trails", "TV Series", "WebAuthn Passkeys". This covers cluster names, chip reasons, and the offline new-folder idea. The cluster folder name is also now an editable field. Enter in that field doesn't submit Save. |
| 2 | New `stripFragmentDirective()` in `bookmark-tree.js`. Both the captured URL and the live tab URL are normalized before comparing and saving. A real navigation still shows the drift banner (tested). |
| 3 | Organize records each bookmark's original position in the journal before moving. It moves highest-position-first and keeps the original order inside the new folder. Undo restores exact positions, newest operation first. It then removes the page bookmark and the folder that operation created, only if they're unchanged and the folder is empty. If it removed the page bookmark the popup was editing, the popup reloads. Older journal entries without positions still Undo by appending. The button now reads "Undo organize". |
| 4 | `restoreRecoverableUndoState` takes the load generation and stops before touching state or the DOM once a newer load has started. Undo now rewrites journal entries under each operation's own page hash, not the current page's. |
| 8 | `redactTextForLlm` now handles two more patterns. **Email addresses** become `[redacted-email]`. **Schemeless links**, meaning a dotted host with a letter TLD followed by a path, query or fragment (for example `example.com/reset?token=…`, `cdn.example.net:8443/a?key=…`, `app.example.io#/…`), are reduced to the bare host, the same way `https://` links already were. Bare hosts (`docs.rs`), `UI/UX`, version numbers like `3.12/3.13`, `owner/repo` and `@handles` stay intact. **Known trade-off:** dotted names followed by a slash look like links, so "Node.js/Deno" becomes "node.js". Model output naming a folder or proposing a clean title is also rejected if it contains an email or a schemeless link. **Disclosure:** the Settings payload text, `PRIVACY.md`, `docs/privacy.html` and `CHROMEWEBSTORE.md` now name these patterns and say plainly that phone, card and account numbers are not detected. **Test:** `Review #8` checks leaks, intact prose, the serialized prompt in both context modes, and model-output rejection; it fails on the previous build. |
| 9 | **Cache removed:** the folder-profile cache in `ranker.js` is gone, along with `clearRankerCache`, the FNV signature and the 4,000-entry map. Only the popup loads the ranker and every open is a fresh realm, so the cache was never warm in production. Its content hashing was pure overhead on the cold path. **Benchmark:** the new `npm run bench` (`scripts/bench-ranking.mjs`) times the full suggestion pipeline cold, in a fresh process per run, on synthetic 2k/10k/30k libraries built from 12 topics and about 130 words. On an Apple M4 / Node 24.14, cold ranking dropped from about 14 / 49 / 133 ms to about 12.5 / 40.5 / 110 ms with the cache removed (median of 11 fresh processes, two rounds). The whole pipeline is now about 23 / 79 / 210 ms. **README:** the "~6 ms on 2,000; ~20–30 ms cold on 10,000" claim is replaced with "about 25 ms for 2,000 and 80 ms for 10,000", naming the method and machine and noting that browser API time is extra. **F-13 test:** it no longer asserts a warm-only time; it checks correctness and a generous 250 ms per-call budget that catches order-of-magnitude regressions. Three other tests that only called `clearRankerCache` were trimmed. The retitle test now guards against stale caching in general. |
| 10 | The Organize button now reads "Save page & move N into “X”", or "Move N into “X”" when this dialog already saved the page. It no longer says "Create", because an existing folder is reused. After a successful Organize, the dialog stays open in both normal and Private windows, with Undo visible and Cancel renamed "Done". It used to auto-close after 700 ms in normal windows. The status line says whether the page was saved and that Undo also works for 30 minutes from this page. After a full Undo the dialog reloads, so Save works again. |
| 11 | The domain-habit cap now evicts the least recently used site: a site is moved to the end when it is used again. **This did not hold in real Brave** (storage returns keys sorted); replaced after the independent pre-ship review by an explicit per-site use-order counter. |
| 13 | The header pill reads "Built-in + model" once local-model results arrive (unless the page is already bookmarked). Docs: "non-reversible" hashes is now "SHA-256 hashes of URLs (not the URLs themselves)". The loopback permission text says the browser grants every port on that host, while Bookmark Pilot only contacts the configured URL. The store description's PERMISSIONS list now includes Scripting and Context menus. |
| 14 | **Source-text asserts:** gone. The two tests that regex-matched `service-worker.js`, `session-store.js` and `popup.js` were deleted and replaced with behaviour tests that run the real code. Five service-worker tests load the real worker against a fake `chrome` and drive its events: port and message sender authorization; the right-click fallback (opaque token only, URL-free handle, Private tabs fail closed, handle removed when window creation fails); an in-flight model call aborted when refinement is turned off (and not by unrelated setting changes); no content POST when the model or permission changes mid-request; and Private tabs never reaching the server. Popup tests cover in-place Refresh of a right-click window whose single-use token is spent, the drift guard on `file://` pages, and the SHA-256 journal key. Breaking the worker four ways and the popup two ways each fails a test. A fifth worker break, removing its own Private-tab check, is masked by the second guard in `storeReviewHandle`, so behaviour stays fail-closed. The only file reads left in tests are `manifest.json`, `popup.html` (to build the fake DOM) and POC data. **Lock fakes:** all three hand-rolled `navigator.locks` fakes were removed, and the suite now runs on Node's real Web Locks. **Real browser:** the new `npm run test:browser` (`scripts/browser-smoke.mjs`) loads the unpacked extension in headless Brave and checks six things: Settings and the popup load under the real extension CSP with no exceptions, violations or console errors (an inline script injected into `popup.html` fails it); a lock held by an extension page is visible to the service worker; closing the page releases that lock; `chrome.storage.session` is shared between page and worker; and bookmark move/index semantics match the Undo fix. It passed 3 of 3 runs. |
| 5 | **Placeholders filled** in `CHROMEWEBSTORE.md`, `PRIVACY.md` and `docs/privacy.html`. **Publisher:** iAnonymous3000. **Support and privacy contact:** the repo's GitHub Issues. The policy warns that issues are public, so people shouldn't post personal details or bookmark contents. **Homepage:** the repo. **Privacy policy:** hosted by GitHub Pages from `docs/` on `main`, at `https://ianonymous3000.github.io/bookmark-pilot/privacy.html`. **Developer contact email:** set in the Chrome Web Store dashboard and deliberately not recorded in the repo. **Gate:** `npm run package:release` passes the strict gate. None of these files go into the ZIP, so the rebuilt ZIP is byte-identical (`bc756f61…`) and the pin is unchanged. |
| 6 | `scripts/generate-store-assets.mjs` was rewritten. It now loads the shipped `popup.html` and `options.html` (real HTML, CSS and JS) in headless Brave, with only `chrome.*` replaced by a sample-data stub. "Select all", the folder-name field and "Test & verify model" are driven through the real controls. The popup is capped at the browser's 600 px height, and the script reports each popup's true content height. The old Swift/WebKit renderer of hand-written markup is gone. All four images were regenerated, and the `CHROMEWEBSTORE.md` screenshot notes describe what they now show. The previous generator and PNGs are backed up in the session scratch folder. |
| 7 | The popup is now capped at 600 px. Only its middle body scrolls, and the header and hint footer stay put. The Save/Cancel row is `position: sticky` at the bottom of the scrolling body, so it is always visible. Error and status banners scroll themselves into view, and after an Organize the Undo card does too. Making the body scroll exposed a squash bug, fixed in the same change: height-limited flex rows such as the URL preview had been shrinking instead of overflowing, so the body's children are now `flex-shrink: 0`. **Regression check:** `npm run assets` fails if Save or Cancel is outside the visible popup or covered. Against the old CSS it reports "#save-btn is outside the visible popup (799–837px of 600)". This check needs a browser, so it is not part of `npm test`. |
| 12 | **Type scale:** the popup now uses a four-step scale with nothing below 12 px. Badges, shortcuts and hints are 12 px, secondary text 13 px, labels and headings 14 px, and chip folder names 15 px. Before, the range was 10.4–14.9 px. **Chips:** the suggestion chips are now a `role="radiogroup"` of `role="radio"` buttons with `aria-checked`, replacing the old `aria-pressed` toggles. Only the selected chip, or the first when none is selected, sits in the Tab order. Arrow keys and Home/End move the selection without leaving the group. Each chip declares its `aria-keyshortcuts` (1–3), because the visible badge is `aria-hidden`. **Regression coverage:** `Review #12` in the test file checks roles, shortcuts, the single Tab stop and arrow, Home and End behaviour; it fails on the previous build. `npm run assets` also fails if any rendered popup text is under 12 px; against the old CSS it reports 10.4–11.7 px on the pill, badges, shortcuts and confidence. |

**UI redesign (after the review):**

- **Scope:** CSS only, in `src/shared/theme.css`, `src/popup/popup.css` and `src/options/options.css`. No HTML or JavaScript changed, so every id, ARIA attribute and button type is as before.
- **Theme:** a cool neutral palette defined once with `light-dark()`. The extension's Chrome 127 minimum supports it, so the duplicated fallback tokens are gone. Elevation comes from soft shadows in light mode and a faint top highlight in dark mode. There is a 2 px focus ring, kept distinct from the accent, and the theme honours reduced-motion and forced-colours preferences.
- **Density:**
  - With a near-match note, the clean-title pill and 2 suggestions, the popup went from 664 px (scrolling) to 568 px. With 3 suggestions it is 567 px.
  - The destination picker, Save/Cancel and the footer now all show without scrolling.
  - Text stays at 12 px or larger, and the popup is still 400 px wide.
- **Contrast:** checked on the rendered DOM in light and dark, as each text node's computed colour against the composited background behind it, plus field borders against 3:1. That covered a scene with every popup state shown (74 nodes) and Settings with every state shown (95 nodes). Nothing fell below AA.
- **Build:** the ZIP was rebuilt and re-pinned, and the store images were regenerated.
- **Generator fix:** `generate-store-assets.mjs` measured the document instead of the dialog. A popup shorter than 600 px therefore reported 600 px and rendered blank space below the footer. It now measures `.popup-shell` and sizes the frame to it, as Brave does.

**Changes outside `src/`:**

- **Docs:** `PRIVACY.md`, `docs/privacy.html` and `CHROMEWEBSTORE.md` now say the journal also stores original positions, and carry the finding-13 wording fixes.
- **Existing test:** one test in `tests/core.test.mjs` (Scenario 7) had its clock-jump hook made order-independent, because move order changed on purpose.

**Verification:**

- **Test runs:** with findings 1–4 fixed, 28/28 tests passed in 25 runs. With 10, 11 and 13 also fixed, 31/31 passed in 6 runs. Now 38/38 pass, after the later fixes added tests and finding 14 removed two source-text tests. One earlier run had a file-level failure while all named tests passed. I couldn't reproduce it, so the cause is unconfirmed. As a precaution, the harness now leaves a stub `window` after each test.
- **Audit:** `npm run audit` passes in draft mode. After finding 5, `npm run package:release` also passes the strict release gate.
- **Packaging:** a `package` dry run in a scratch copy passed the ZIP save smoke check.

**Rebuilt and re-pinned:**

- `dist/bookmark-pilot-v1.0.0.zip` was rebuilt with `npm run package`.
  - It was built through the draft gate. Once finding 5 was filled in, `npm run package:release` rebuilt it through the strict gate, and the result was byte-identical.
  - The first rebuild, after findings 1–4, was 110,906 bytes, SHA-256 `28cf52df…5e07ad`.
  - A second rebuild, after 10, 11 and 13, was 111,459 bytes, SHA-256 `9b0fd337…69fb`.
  - A fourth rebuild, after finding 7, was 112,096 bytes, SHA-256 `4add2643…72dc`.
  - A fifth rebuild, after finding 12, was 112,680 bytes, SHA-256 `4fb01728…525b`.
  - A sixth rebuild, after finding 8, was 113,324 bytes, SHA-256 `a0162c73…fbd5`.
  - A seventh rebuild, after finding 9, was 113,060 bytes, SHA-256 `bc756f61…3efb`.
  - An eighth rebuild, after the UI redesign, was 114,533 bytes, SHA-256 `07014309…0300`.
  - The current rebuild, after the independent pre-ship review fixes, is 117,804 bytes, SHA-256 `c948e12c8dfb9ac218d2b4094d158aa667106ba36e6856342bd4d1f4aa5ca4e0`. It was built through the strict release gate.
  - It holds the same 18 runtime files, byte-identical to `src/` (`npm run check:zip`).
- `EXPECTED_RELEASE_ZIP_SHA256` in `scripts/launch-brave-poc.mjs` now pins `c948e12c…`, and the launcher's own SHA-256 is now `56372e59…`.
- The POC kit's `--seed-only` check works with the current ZIP in headless Brave 158 (1.100.59), passing 3/3 runs. It verifies the pin, stages the 18 files, seeds the bookmarks, and confirms they survive a restart.
- **Launcher race (pre-existing, now fixed):**
  - **Symptom:** the seed check failed about 1 run in 4–5 with `ReferenceError: chrome is not defined`. The old shipped ZIP failed the same way, so this was not a regression.
  - **Cause:** the launcher evaluated its seed script in the service worker before the worker's `chrome` bindings existed.
  - **Fix:** `runGracefulHeadlessBrave` now waits, for up to 15 s, until `chrome.bookmarks`, `chrome.storage.local`, `chrome.storage.session` and `chrome.permissions` exist before running either the seed pass or the verify pass.
  - **Result:** 12 of 12 runs passed after the fix, against 7 of 9 before.
  - **Hash:** the launcher's SHA-256 was `607f2295…eef5c7` after this fix, before the second re-pin.
- Any existing POC profile is now "stale" against the new pin and needs `--reset`.

**Not done:**

- `dist/bookmark-pilot-brave-poc.mp4` still shows the old build, including the "Passkey Authn" folder, the reversed Undo, and the auto-closing dialog.
- Screenshots were re-rendered after the UI redesign.
  - Screenshot 1: the whole dialog fits at 567 px, with no scrolling. After finding 7 it was 666 px, and the destination picker scrolled under the pinned Save/Cancel row.
  - Screenshot 2: popup content is 792 px (925 px before the redesign). The body is scrolled to the cluster card, with Save/Cancel and the footer still in view.
- **Minor side effect:** the right-click fallback window is 640 px tall. A typical dialog is now shorter than that, so the window shows empty background below the dialog. It was about 40 px with the 600 px cap, and is roughly 70 px at the redesigned 567 px height. Not measured in a real window.
- **New observation, not fixed:** loose-bookmark clustering is sensitive to extra page words. A clear three-link "espresso grinder" cluster disappears when the page also carries a site name ("Coffee Lab") and model words ("Gen 2"), because they dilute the page vector below the 0.34 similarity threshold. Screenshot 2 uses the same page data as the regression test.
- The fixed popup has not been clicked through in a visible Brave window; the seed check only exercises the service worker.
- No runtime files changed for finding 14 (only tests, scripts and docs), so that round left the ZIP (`bc756f61…`) and its pin unchanged.

## Independent pre-ship review (2026-11-30)

An independent review exercised the build in real Brave: native popups, real storage, local model daemons and two concurrent launchers. The report itself is not in this repository. What it found and what changed:

| Priority | Finding | Fix | Real-Brave or regression check |
|---|---|---|---|
| P1 | Undo deleted a page bookmark and folder that the user had renamed or moved after Organize. | The journal records hashes of the created titles and the folder's parent. Undo removes each created object only while it is unchanged; older entries without that evidence keep their objects. Undo says when it kept something. | Two popup tests fail on the old code: rename and move from another window, and folder moved only. `npm run test:browser` check 9 drives the real popup in Brave against a real page: Organize, then Undo after renaming the bookmark and renaming and moving the folder. On the pre-fix code it fails because both were deleted. |
| P1 | Two launchers could own one demo profile. | The lock code moved to `scripts/lib/profile-lock.mjs`. The complete owner record is published atomically, via a temp file and a hard link. An unreadable lock younger than 60 s stays locked. Stale locks are broken one at a time, under a breaker lock, by renaming them and checking they are the same file. The profile path resolves to the same lock before and after the folder exists; on macOS, `/var` and `/private/var` used to give two different locks. The target is re-classified under the lock. | `tests/profile-lock.test.mjs`: 8 processes race to acquire. The old code had more than one owner in every round (10 of 10 in my run, with 4–6 owners each). The new code had exactly one owner in every round (10 of 10 here; the fixing agent also ran 2,000 with none). In real Brave, two launchers started together on one profile: exactly one ran each time, 3 of 3. |
| P1 | CSS-hidden headings and paragraphs reached the page summary and the optional model prompt. | The extractor asks the browser whether each element is rendered (`checkVisibility`, including ancestors, closed `<details>` and opacity), skips clipped text, and never falls back to `textContent`. Docs now say "rendered". | `npm run test:browser` check 5 fails on the old code with 3 leaked headings. |
| P1 | The store worksheet said web history was "Not accessed". | The worksheet, privacy policy and Pages copy describe the active URL, saved-bookmark URLs, per-site counts and the new journal fields. Dashboard answers still need confirming. | Docs only. |
| P2 | Closing the dialog between the last restore and cleanup left the folder and page behind, with no Undo. | Reopening finishes the cleanup, still unchanged objects only, when the journal shows the user clicked Undo. Without that claim nothing is deleted. | Popup tests, which create the claim with the real session-store function (one fails on the old code). |
| P2 | The 500-site cap evicted a recently used site in real storage. | Explicit use-order counter (see the correction above). The reset clears it. | `npm run test:browser` check 6 fails on the old code. The storage fakes now return sorted JSON copies, like the browser. |
| P2 | Keyboard focus could sit entirely behind the pinned Save row. | `scroll-padding` reserves the row's height in the scrolling body. | `npm run test:browser` check 7 (Tab through a long checklist, with a hit-test) fails on the old CSS. |
| P2 | Inline code in Settings rendered at 10.2–11.9 px. | Inline code never drops below 12 px. | `npm run test:browser` check 8 (all Settings text, setup help open) fails on the old theme with 10.2–11.9 px. |
| P2 | Local addresses (`localhost:8080/…`, `127.0.0.1/…`, `[::1]:…`) and `/topic#section` survived redaction. | These forms are now redacted; ordinary prose is kept. Settings now says a host grant covers every port on that host. | Unit test. |
| P2 | A hidden Save button and a broken privacy link passed CI. | `npm run test:browser` checks that Save is visible and unobstructed. The release audit checks every relative link on the Pages site. | Both checks fail on deliberately broken copies (Save hidden with CSS; privacy link pointed at a missing page). |
| P2 | The home page overstated what runs inside Brave and what Private windows record. | Qualified: the built-in engine runs inside Brave, the model server is a separate program, and bookmarks saved in Private windows persist. | — |
| P3 | An empty strip of about 76 px beside the popup. | A `max-width` rule let the longest unbreakable line set the popup's width while Brave measured it. The popup now has a fixed 400 px intrinsic width that fills wider windows. | In the real toolbar popup on the demo's Passkeys page, the window was 476 px wide (76 px strip) with the old CSS and is 400 px now. |
| P3 | Seed-only runs kept the terminal busy for about 20 s. | The losing timers are cleared; the 20 s graceful-exit allowance is unchanged. | A seed run now finishes in about 2 s. |
| P3 | Redirect refusals looked like an offline server. | The message names both causes. | — |
| P3 | The demo guide had no Settings scene and described the old Undo. | Five scenes, with an accurate Undo description. | — |

Still open, and not fixable in code:
- the license;
- re-recording the MP4;
- the Store category and private dashboard answers;
- the 128 px icon padding;
- recalibrating cluster detection (the README no longer claims full recall);
- a second physical Mac;
- a screen-reader pass.

## Scope and method

The review brief arrived truncated partway through dimension 1 ("Audit `src/popup/popup.js`, `src/core/session-store.js`, and `src/core…"). I covered:

- correctness and concurrency
- security
- privacy
- performance
- design, UX and accessibility
- docs, store assets and release readiness
- the test suite
- the Brave POC kit

**What was done:**

- **Read in full:** every runtime JS and HTML file, `scripts/package.mjs`, `poc/fixture-server.mjs`, `poc/seed.json`, `README.md`, `PRIVACY.md`, and `CHROMEWEBSTORE.md`.
- **Read in part:**
  - The POC launcher: argument parsing, path safety, reset/ownership, and headless seeding.
  - `tests/core.test.mjs`: the perf test, the source-text tests, the three Web Locks fakes, and targeted greps.
  - `docs/privacy.html`: the summary section plus a key-claim parity check against `PRIVACY.md`.
  - The CSS files: grepped for sizing, focus, sticky positioning, and colour tokens. `options.css` was not opened.
- **Store assets:** all four PNGs viewed.
- **Commands run:** `npm test` and `npm run audit:release`.
- **Artifacts:** hashed every claimed artifact and diffed the release ZIP against the source tree.
- **Probes:** wrote targeted break-it scripts. They are kept in [`probes/`](./probes); run them with `node review/2026-11-30/probes/<file>`. They were written against the original build, so against today's `src/` they print the **fixed** behaviour. The outputs quoted in findings 1–4 come from the original build.
- **Demo video:** sampled frames from the POC demo video with ffmpeg.

**Evidence tags used below:**

- **Reproduced:** made to happen by a script, a browser, or the shipped demo video.
- **Code-confirmed:** follows directly from the cited lines; not executed.
- **Inferred:** a reasoned conclusion that was not directly observed.

## Verdict

The security and privacy engineering is strong:

- strict sender checks
- no HTML sinks
- loopback-only, redirect-blocked fetches
- a schema-locked model output
- no writes from Private windows
- a real write-ahead journal

The bugs that matter are in the **product logic**, not the hardening. Four correctness issues were reproduced, and none is caught by the 19 passing tests:

1. Cluster "Create & move" and the offline new-folder idea propose garbled names. The shipped demo video creates a folder named "Passkey Authn" and offers "+ Create “Authn”".
2. Saving any page opened from a `#:~:text=` highlight link always hits the "tab navigated" banner, and Refresh loops.
3. Undo puts bookmarks back in the wrong order and leaves the new folder behind. The demo video shows this as well.
4. A Refresh during load can paint the previous page's Undo card onto the new page. The trigger window is narrow.

Separately, the strict release gate fails on placeholder fields, which the docs already disclose.

Recommendation: **not ready for store submission** until findings 1–3 and the release gate are fixed. None of them is large.

## Artifact verification

| Check | Result |
|---|---|
| `dist/bookmark-pilot-v1.0.0.zip` size / SHA-256 | 106,081 B / `6ec72007…984da`, matching the claim |
| ZIP vs. `src/` + `manifest.json` + `icons/` | 18 files, byte-identical, no stray files |
| `launch-brave-poc.mjs`, `fixture-server.mjs`, `seed.json`, `.mp4` hashes | `b5794425…`, `88122c89…`, `db1b2256…`, `373d6217…`: all match |
| `npm test` | 19/19 pass (~2 s) |
| `npm run audit:release` | **FAILS**: placeholders in `CHROMEWEBSTORE.md`, `PRIVACY.md`, `docs/privacy.html` |

---

## Findings (most severe first)

| # | Sev | Area | Finding | Evidence |
|---|---|---|---|---|
| 1 | High | Correctness / UX | Cluster and new-folder names are stemmed or camelCase fragments, created as real folders | Reproduced (probes + demo video) |
| 2 | High | Correctness | `#:~:text=` URLs always trigger the drift banner; Refresh loops | Page side reproduced (Chromium 156 + harness); tab side inferred |
| 3 | Medium | Correctness | Undo reverses order, appends at end, and leaves the created folder and page bookmark | Reproduced (demo video) + code |
| 4 | Low | Concurrency | A stale load writes the old page's Undo state into the refreshed popup | Reproduced (harness; handler invoked directly) |
| 5 | Medium | Release | Strict release gate fails; ZIP built in draft mode | Reproduced |
| 6 | Medium | Store accuracy | Screenshot 3 is stale vs. the shipped Settings UI and overstates redaction | Reproduced (visual diff) |
| 7 | Low-Med | Design | Save/Cancel are not sticky and get pushed below the popup's bottom edge | Seen in one demo frame + CSS |
| 8 | Low | Privacy | Redaction misses schemeless `host/path?token=` and email addresses | Reproduced |
| 9 | Low | Perf / docs | README latency figures not reproduced; the profile cache never survives a popup open | Reproduced + code |
| 10 | Low | UX | Organize label hides that the current page is also saved; Undo is undiscoverable after auto-close | Code-confirmed |
| 11 | Low | Correctness | Domain-habit cap evicts the first-inserted host, not the least recently used | Code-confirmed |
| 12 | Low | A11y | Popup text is mostly 10.4–12.6 px; chips use toggle semantics for a single choice | Code-confirmed |
| 13 | Nit | Docs | "Non-reversible" hash, "single host" permission, and the "Built-in" pill overstate or mislabel | Code-confirmed |
| 14 | Process | Tests | The suite misses every bug above; it uses source-text regex asserts and hand-rolled lock fakes | Code-confirmed |

### 1. Cluster folder names are garbled stems — High

**Where:**

- `src/core/ranker.js:873-884`: `detectLooseCluster` builds `suggestedName` from `matchedTerms`.
- `matchedTerms` are vector keys after `stemToken` (`ranker.js:159-177`) and the ASCII camelCase split (`ranker.js:69,191`).
- `popup.js:1418-1509` creates the folder with that exact name. The name cannot be edited first.

**When it triggers:** a cluster only forms when the page and at least two loose bookmarks in the same root folder share a large share of title words. My first run used natural, longer titles ("Hiking the John Muir Trail" vs. "Best hiking boots 2026") and formed **no** cluster in any of five cases. The cases below use titles with strong overlap, which is what the feature looks for.

**Repro:** `probes/p_cluster_names.mjs`.

| Page title + 2 matching loose bookmarks | Folder the button offers to create |
|---|---|
| "Hiking trails" | **"Hik Trail"** |
| "Baking bread" | **"Bak Bread"** |
| "Horror movies" | **"Horror Movy"** |
| "Kubernetes networking" | **"Kubernete Network"** |
| "TV series reviews" | **"Tv Sery"** |
| "Shared expenses tracker" | **"Expens"** |

**Also in the shipped demo video:**

- **Created folder:** the status line reads "Organized 4 bookmarks into “Passkey Authn”", and that folder appears on the Bookmarks Bar.
- **Where the name comes from:** "passkeys" is stemmed to "passkey", and "WebAuthn" is split by camelCase into "Web" (a stop word) and "Authn".
- **Reproduced offline:** `probes/p_passkeys_demo.mjs` re-runs the shipped seed with the passkeys fixture and gets the same two tokens. It produces "Authn Passkey"; the order differs because my page signals approximate the live DOM extraction.
- **Same flow, other surfaces:**
  - The offline new-folder idea offers **"+ Create “Authn”"**, via `suggestLocalNewFolder`'s token fallback (`ranker.js:943-964`).
  - A chip reason reads "Similar bookmarks (passkey, authn)".
  - Stems also appear in reasons like `folder topic "hik"` (`ranker.js:667`).

**Fix:**

- Keep a stem-to-surface-form map while tokenizing the matched titles, and display the most frequent original word ("Hiking Trails").
- Don't split camelCase for display.
- Prefill the name into an editable field, e.g. by reusing the New-folder panel, instead of creating it directly.
- Add regression cases for -ing, -ies, -ed, -es, and camelCase words.

### 2. Text-fragment links break Save — High

**Where:**

- `src/core/page-extractor.js:17` captures `location.href`.
- `popup.js:2395` uses it as `state.activeUrl`.
- `popup.js:1060-1062` compares it to `chrome.tabs.get().url`.

**Mechanism:**

- Chromium strips the fragment directive (`#:~:text=…`) from `location.href`, but the browser-side tab URL keeps it.
- **Page side, reproduced:** in a Chromium 156 browser, `location.href` returned `…/espresso-guide`.
- **Tab side, inferred:** that browser's own tab list showed `…/espresso-guide#:~:text=Espresso`. That is the browser's committed URL, which is what `chrome.tabs.get().url` returns in Chrome. I did **not** call `chrome.tabs.get` in Brave.
- **The harness** (`probes/p_textfrag.mjs`) assumes that tab-side behaviour and reproduces the popup's response to it.
- **To close the gap:** a throwaway extension with the `tabs` permission in headless Brave would settle it in a few minutes.

**Effect (reproduced in `probes/p_textfrag.mjs`):**

- Every Save shows "This tab navigated to a new URL…" and creates nothing.
- **Refresh** reloads into the same state, so the next Save shows the banner again: an endless loop.
- Only "Save original URL" works. It saves the URL without the directive.

**Who is affected:** anyone arriving from Google featured-snippet results or "Copy link to highlight", which is common.

**Fix:**

- Strip the `:~:` directive from both URLs before comparing.
- Use `tab.url` without the directive as the canonical bookmark URL. Keep `capturedUrl` only to detect same-document drift.
- Add a test.

### 3. Undo is unfaithful and partial — Medium

**Where:**

- `popup.js:1814`: `chrome.bookmarks.move(rec.id, { parentId: rec.originalParentId })` passes no `index`, so each bookmark is appended at the end of its parent.
- Journal items (`popup.js:1513-1520`) never record the original index.
- Undo never touches `createdFolderId` or `createdBookmarkId`.

**Shown in the demo video** (bookmarks-bar crops across the timeline):

| Moment | Bookmarks Bar |
|---|---|
| Before | … Recipes, W3C WebAuthn…, Passkeys & WebAuthn…, FIDO2… |
| After Organize | … Recipes, Passkey Authn |
| After Undo | … Recipes, **Passkey Authn**, FIDO2…, Passkeys & WebAuthn…, W3C… |

The three bookmarks come back in reverse order and the folder stays. On the Bookmarks Bar, position *is* the organization, so Undo visibly reshuffles it.

**Fix:**

- Record `index` per item and restore in ascending original-index order.
- Journal the created folder and page bookmark, and remove them on Undo if they are unchanged. If you'd rather not, rename the button to "Move N links back" and say the folder stays.

### 4. Stale load paints the old page's Undo card — Low (narrow trigger)

**Where:** `restoreRecoverableUndoState` (`popup.js:784-887`) writes `state.commitState.movedRecords` and un-hides the cluster card without checking `state.loadGen`. `loadPopupForTab` only checks the generation after it returns (`popup.js:2492-2493`).

**Repro:** `probes/p_staleload.mjs`.

1. Make the session read slow.
2. Start load #1 on page one, which has a journaled cluster move.
3. Navigate the tab, then fire the Refresh button's click handler directly to start load #2. In the real UI that button is only reachable once a drift banner is showing; the probe skips that step.
4. **Result:** the popup shows page two's URL with page one's "Recent cluster move" card and **Undo** button.
5. Clicking Undo there would reverse page one's move. Any leftover items would be rewritten under page two's `pageUrlHash` (`popup.js:1836-1849`).

**Trigger window:** Save, then the drift banner, then Refresh, all while the journal read is still in flight. This is milliseconds in practice; it widens with many journal entries or slow storage.

**Fix:** pass `gen` into `restoreRecoverableUndoState` and bail before every state or DOM write when it no longer matches.

### 5. Release gate fails — Medium (status, already self-disclosed)

`npm run audit:release` exits 1. These fields are still placeholders:

- Publisher, contact email, support URL, homepage, and privacy-policy URL in `CHROMEWEBSTORE.md`.
- The contact line in `PRIVACY.md` and `docs/privacy.html`.

The current ZIP was built by the draft `npm run package`, not `package:release`. Fill the fields, host `docs/privacy.html`, then rebuild with `package:release`.

The placeholders live outside the ZIP, so filling them alone won't change it. But any runtime fix (findings 1–4) will change the ZIP's SHA-256, so the POC kit's pinned `EXPECTED_RELEASE_ZIP_SHA256` will need updating.

### 6. Screenshot 3 doesn't match the shipped Settings page — Medium (listing accuracy)

**Mismatches with `options.html` / `local-llm.js:1309-1314`:**

- The screenshot's payload box says "up to 3 headings (**embedded URIs redacted**)". The shipped copy says "best-effort redaction of common URI/www/query-path patterns". The screenshot claims more than the code does.
- The caveat note differs from the shipped one.
- The "Local server type" (Ollama / LM Studio) radio row and the field hints are missing.

**Also:**

- `CHROMEWEBSTORE.md` says the screenshot is "matching the shipped UI".
- `generate-store-assets.mjs` says it renders "in headless Brave/Chromium". In fact it renders **hand-written markup in WebKit (a Swift `WKWebView`)**, using the real CSS but not the real HTML or JS. That is why the mock drifted.

**Fix:** regenerate from the real `options.html` / `popup.html` in Chromium, for example during the POC seeding pass you already run.

### 7. Primary actions not sticky — Low-Medium

**Where:** `popup.css` has no `position: sticky`.

**Seen in the demo:** in the real Brave popup at about t=26 s, adding the "Bookmark saved." banner pushes the Cancel/Save row below the popup's bottom edge. Only the top of the buttons is visible. That is a single frame, though, and it is just before auto-close.

**Height estimate:** with the full popup state open, the content is roughly 900–1000 px against Chrome/Brave's 600 px popup limit:

- 3 suggestion chips
- the new-folder idea
- the cluster card with up to 8 rows
- the destination picker

So Save and Cancel will scroll out of view in normal use too. The bulk-move card also sits *above* the main save path.

I did not measure this in a live popup.

**Fix:**

- Make the header and actions row sticky.
- Collapse the cluster card behind a one-line disclosure.

### 8. Redaction gaps — Low

**Repro:** `redactTextForLlm` passes these through unchanged:

- `Reset link: example.com/reset?token=SECRET123`
- `See docs.google.com/document/d/1AbCdEf/edit`
- `jane.doe@corp.example`

The docs promise redaction of "query/slash paths". In practice only paths that start at a delimiter are redacted. The destination is the user's own loopback server, so the impact is low.

**Fix:** either add a `host.tld/…` pattern or narrow the wording to "paths beginning with `/`".

### 9. Performance claims and cache — Low

**Measured (`probes/bench.mjs`):**

- Setup: Node 24.14 on this Mac, a synthetic 25-word vocabulary, flatten + exact/near match + rank + new-folder + cluster, sizes run in sequence in one process.
- **~24–32 ms at 2k** bookmarks, **~88–98 ms at 10k** (rank alone ~53 ms), ~238 ms at 30k.
- The README's "~6 ms on 2,000; ~20–30 ms cold on 10,000" was **not reproduced** by this method. Latency is still fine in absolute terms.

**Cache:**

- `ranker.js` is imported only by the popup, so the folder-profile cache dies with every popup and production always takes the cold path.
- Test F-13 asserts only the *warm* time (≤ 20 ms), which production never sees.

**Fix:**

- Quote cold numbers.
- Assert cold time in the test.
- Drop the cache or move it to the service worker.

### 10. Organize and Undo UX — Low

- **Hidden side effect:** the button "Create "X" & move N" also creates a bookmark for the *current page* inside X (`popup.js:1486-1508`), and it reuses an existing X if there is one. The label mentions neither.
- **Undo is undiscoverable:** after a normal (non-private) organize, the popup auto-closes after 700 ms (`popup.js:1732-1736`). Nothing says Undo is available by reopening on the same page within 30 minutes.
- **Fix:** say "Save page + move N into X", and show "Undo available for 30 min" before closing. Better still, keep the popup open with an Undo button.

### 11. Domain-habit eviction is FIFO, not LRU — Low

At `settings.js:358-362`, reassigning an existing host key keeps its original insertion position. So the 500-host cap evicts the *first-ever* host, even if it is used daily.

**Fix:** delete and re-insert the key on update, or store a last-used timestamp.

### 12. Legibility and semantics — Low

- **Small text:** most popup text is `0.65–0.79rem` (about 10.4–12.6 px). Colour contrast is good (muted `#484e5c` on white is about 8:1), but the sizes are small for a dense dialog.
- **Chip semantics:** suggestion chips are `aria-pressed` toggle buttons, but they act as a single-choice group, so a radiogroup would announce correctly.
- **Shortcut badges:** the 1–3 badges are `aria-hidden` and the chips have no `aria-keyshortcuts`.

### 13. Wording nits — Nit

- **"Non-reversible" hashes:** "non-reversible SHA-256 URL hashes" (privacy docs) are unsalted. Anyone with a candidate URL can confirm a match, and the same record holds bookmark IDs that map back to URLs. The threat is low because session storage is extension-only. Say "hashed" rather than "non-reversible".
- **"Single host" permission:** the optional permission `http://localhost/*` has no port, so a grant covers **every port** on that host. The code only calls the configured port, but the store text "single configured loopback host" should say so.
- **"Built-in" pill:** the header pill reads "Built-in" even when model results are on screen (`popup.js:2509`; visible in screenshot 1 next to `llama3.2:3b · 0.9s`).
- **Missing permissions:** the detailed store description's PERMISSIONS list omits `scripting` and `contextMenus`. The justification table includes them.

### 14. Test-suite adequacy — Process

**What the suite looks like:** 19 tests in one 3,230-line file, named after earlier audit IDs.

**Problems:**

- **Source-text asserts:** 7 file reads of `src/` and 15 regex assertions check source text rather than behaviour. For example, `tests/core.test.mjs:940-959` asserts that strings like `recheckConsent` appear in the file.
- **Hand-rolled lock fakes:** the suite fakes `navigator.locks` by hand even though Node 24 ships a real one. The fake at `:163` is a single global mutex that ignores lock names and the `ifAvailable` argument form. The later fakes, at `:969` and `:2240`, do model `ifAvailable`.
- **Missed bugs** (by grep):

  | Searched for | Hits | Relevant finding |
  |---|---|---|
  | `suggestedName` | 0 | cluster-name quality (finding 1) |
  | `:~:` | 0 | text-fragment URLs (finding 2) |
  | `index:` | 0 | Undo order (finding 3) |
  | `loadGen` | 0 | interleaved loads (finding 4) |

  Refresh is clicked once (`:1976`), but never while another load is still running.

**Recommendations:**

- Turn each finding above into a behavioural regression test.
- Use the real `navigator.locks`.
- Add one real-browser end-to-end smoke run. The POC kit already launches Brave with the unpacked build, so this is cheap.

---

## Checked and sound

Unless noted, these conclusions come from reading the code plus the existing tests (code-confirmed). There was no multi-context browser run. The Journal item matters most for the concurrency dimension, and it was **not** exercised across real popup and service-worker contexts.

- **Messaging:**
  - `isAuthorizedSender` requires our extension ID *and* an exact extension-page URL.
  - There is no `externally_connectable` and there are no content scripts.
- **DOM:** no `innerHTML`, `insertAdjacentHTML` or `eval`; all rendering uses `textContent`. The CSP is strict, with `connect-src` limited to self and loopback.
- **Fetch hygiene:**
  - Endpoint validation is http-only, loopback-only, and rejects credentials, queries and fragments; the path must be root or `/v1`.
  - Every fetch uses `redirect: 'error'` and `credentials: 'omit'`.
  - Responses are capped at 2 MB, and there are timeouts.
  - Requests abort when the port disconnects, when settings change, and when the permission is removed.
  - Consent is re-checked before every content-bearing POST, including the json_object retry.
- **Model output:**
  - Folder keys are mapped through opaque `f0…fN` keys to writable folders only.
  - The schema check requires an exact key set.
  - Folder names and titles are sanitized, and URIs are rejected.
  - Nothing is auto-applied.
- **Private windows:**
  - No storage writes.
  - No model calls, enforced in both the popup and the service worker.
  - Undo works in memory until the user clicks Done.
- **Edits:**
  - Matching is by exact URL.
  - A synchronous submit lock blocks double saves.
  - Edits merge safely, with a confirmation step on conflicting changes.
  - Drift confirmation is one-use and scoped to the action, URL and bookmark ID.
- **Journal:**
  - Each move is journaled as "pending" before it happens.
  - Per-operation Web Locks guard against concurrent owners, and writes are checked by revision.
  - The 20-entry cap never evicts an operation that is still running.
  - Liveness checks use `ifAvailable`, so nothing waits while holding the journal lock, and I found no deadlock path.
- **Permissions:** the set is minimal, and optional host permissions are requested inside the user gesture with no await before them.
- **POC kit:**
  - It binds to loopback only and checks a nonce on every advertised URL.
  - `--reset` refuses any non-empty directory that lacks the ownership marker.
  - Profile paths are checked against `/`, home, tmp and the repo root.
  - One minor risk: the CDP port during headless seeding is reachable by local processes for a few seconds. That is acceptable for a dev kit.

## Not verified

- Live Ollama or LM Studio runs; Ollama's handling of `think: false` across versions; whether Ollama's default `OLLAMA_ORIGINS` already allows extension origins.
- Chrome/Brave Local Network Access prompts for loopback fetches from an extension service worker, and service-worker lifetime during model calls longer than 30 s.
- The Brave-side tab URL for text-fragment links (finding 2 is inferred from Chromium).
- That the browser, not the renderer, supplies `sender.url`, so a compromised page can't pass the sender check. This is standard Chromium design, but I didn't test it.
- Cross-context Web Locks behaviour is now partly verified by `npm run test:browser`: a page-held lock is visible to the worker and released when the page closes. Two popups organizing the same page at once in a real browser was not exercised.
- The real popup height at 600 px (finding 7), and a screen-reader pass.
- The full MP4; only sampled frames were reviewed.

## Suggested fix order

1. Finding 2: text-fragment URL normalization. A small change with a high hit rate.
2. Finding 1: surface-form cluster names and an editable name.
3. Finding 3: Undo with original indexes and cleanup of the created folder.
4. Finding 4: generation guard in `restoreRecoverableUndoState`.
5. Finding 7 and 12: sticky actions and type sizes.
6. Docs and assets: regenerate screenshot 3 from the real UI, correct the perf numbers, fix the wording, fill the placeholders, then run `package:release` and re-pin the POC hash.
7. Add regression tests for each of the above.
