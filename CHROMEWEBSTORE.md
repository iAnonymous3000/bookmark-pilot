# Chrome Web Store Listing — Bookmark Pilot

> Last Updated: 2026-11-30

## Store Listing

**Extension Name** [REQUIRED]
Bookmark Pilot

**Short Description** [REQUIRED]
Suggests the best bookmark folder and a clean title as you save pages, running privately in your browser.

**Detailed Description** [REQUIRED]
Save pages to the right bookmark folder in one keystroke instead of hunting through nested menus or dumping links into a cluttered bookmarks bar.

FEATURES
• Instant folder suggestions — Recommends your top matching bookmark folders with match scores and clear reasons based on folder paths, saved bookmarks, and domains. Works across English and non-Latin languages as well as emoji-named folders.
• Predictable defaults — Only pre-selects a top folder when it clearly beats the runner-up, and never shifts your destination once you start typing or navigating.
• One-click clean titles — Strips verified site suffixes and unread notification badges into a clickable suggestion pill with full Undo back to your edited title.
• Smart new folder ideas — Suggests a concise new folder name whenever you save a topic that does not fit any existing folder yet.
• Loose bookmark cleanup — Detects topically related unorganized links in your root bookmark folders and shows a selectable checklist so you choose exactly which bookmarks move into a new folder, with undo support.
• Fast keyboard workflow — Press Alt+Shift+D (Option+Shift+D on macOS) to open, tap 1–3 to pick a suggested folder, filter large folder trees as you type, and press Enter to save.
• Safe bookmark editing — Matches exact URLs when editing or removing existing bookmarks so distinct pages or hash routes are never overwritten by mistake.
• Optional local model server — Works out of the box with zero setup using the built-in browser engine, or optionally connects to a local model server you run on your own computer (such as Ollama, LM Studio, or llama.cpp) with a minimized, user-controlled payload.

HOW TO USE
1. Open any webpage you want to save and click the Bookmark Pilot toolbar icon, press Alt+Shift+D (Option+Shift+D on macOS), or right-click the page and choose Save with Bookmark Pilot.
2. Review the suggested folders and optional clean title, or filter your full folder list.
3. Press Enter or click Save Bookmark to confirm.
4. (Optional) Open Settings via the gear icon to configure and verify a local model server on your own machine.

PRIVACY
Bookmark Pilot has no developer servers, no accounts, no analytics, and no tracking. Built-in folder ranking runs directly in your browser. Optional local server refinement is off by default, restricted to loopback addresses, and never runs in Private windows. Saved bookmarks follow your browser’s own bookmark sync settings.

PERMISSIONS
• Bookmarks — Needed to read your folder hierarchy for suggestions, detect exact existing bookmarks, and create, rename, move, or remove bookmarks when you confirm.
• Active tab — Used only when you explicitly invoke Bookmark Pilot to read the current webpage’s URL, title, description, keywords, site name, and rendered headings for folder matching.
• Scripting — Runs a single read-only extractor on that page, only after you invoke Bookmark Pilot, to read its title, description, keywords, site name, rendered headings, and a short snippet of rendered text. Hidden text is skipped.
• Context menus — Adds one “Save with Bookmark Pilot…” item to the page right-click menu; it only opens the review dialog.
• Local storage — Saves your settings and optional non-private domain habits (with a use-order counter per site) locally in your browser.
• Optional loopback access — Requested only if you choose to test or enable a local model server in Settings so the extension can reach your chosen localhost or 127.0.0.1 server. Brave grants this for every port on that host; Bookmark Pilot only contacts the server URL you configure.

SUPPORT
Questions, bug reports, or feature suggestions: https://github.com/iAnonymous3000/bookmark-pilot/issues

Version 1.0.0 — Initial release with built-in multilingual folder ranking, exact-URL editing, one-click clean titles, selectable loose-bookmark clustering, live folder filtering, Private window isolation, and optional loopback model server refinement.

**Category** [REQUIRED]
Productivity *(to confirm: the dashboard's current category list has changed, e.g. "Workflow & Planning". Pick from the live list before submitting.)*

**Single Purpose** [REQUIRED]
Suggests matching bookmark folders and clean titles as you save web pages in your browser.

**Primary Language** [REQUIRED]
English

## Graphics & Assets

| Asset | Dimensions | Status | Filename |
|-------|-----------|--------|----------|
| Store Icon [REQUIRED] | 128×128 PNG | ✅ Ready | `icons/icon-128.png` |
| Screenshot 1 [REQUIRED] | 1280×800 PNG | ✅ Ready | `store-assets/screenshot-1-suggestions-1280x800.png` |
| Screenshot 2 [RECOMMENDED] | 1280×800 PNG | ✅ Ready | `store-assets/screenshot-2-cluster-new-folder-1280x800.png` |
| Screenshot 3 [RECOMMENDED] | 1280×800 PNG | ✅ Ready | `store-assets/screenshot-3-settings-1280x800.png` |
| Small Promo Tile [RECOMMENDED] | 440×280 PNG | ✅ Ready | `store-assets/promo-small-440x280.png` |
| Marquee Promo Tile | 1400×560 PNG | ⬜ Optional | |

### Screenshot Notes
Screenshots 1–3 are produced by `npm run assets`, which runs the shipped `popup.html` / `options.html` (real HTML, CSS, and JavaScript) in headless Brave with sample bookmarks, replacing only the `chrome.*` APIs. The popup is shown at most 600 px tall, the browser's popup height limit. Its header, Save/Cancel row, and footer stay pinned while the body scrolls, so screenshot 2 shows the real scrolled dialog.
- **Screenshot 1 (`screenshot-1-suggestions-1280x800.png`)**: Light-mode popup on a GitHub page after a local model reply (`llama3.2:3b · 0.9s`, header pill `Built-in + model`): three `Model`-badged folder suggestions with reasons and `1`–`3` shortcuts, the one-click Clean Title pill, and the last-used folder `Rust (12)` pre-selected. The whole dialog fits without scrolling (567 px).
- **Screenshot 2 (`screenshot-2-cluster-new-folder-1280x800.png`)**: Dark-mode built-in engine, scrolled to the loose-bookmark checklist: three related loose links selected with Select all, the folder name edited to “Espresso Grinders”, and the `Save page & move 3 into “Espresso Grinders”` button.
- **Screenshot 3 (`screenshot-3-settings-1280x800.png`)**: Settings scrolled to the optional local model server: loopback permission badge (`http://localhost/*`) with Revoke, server type and URL, the `Test & verify model` success banner, the off-by-default extended-context toggle, and the payload disclosure.
- **Small Promo Tile (`promo-small-440x280.png`)**: Promotional graphic (not a UI capture) with the extension icon, headline, and stylized folder matches.

## Permissions Justification

| Permission | Type | Justification |
|------------|------|---------------|
| `bookmarks` | permissions | Reads the user's bookmark folders and saved titles locally to compute folder recommendations, detects exact existing bookmarks for the current URL, avoids read-only managed folders, and creates, moves, renames, or removes bookmarks and folders only when the user confirms in the dialog. |
| `activeTab` | permissions | Grants temporary access to the active tab's URL, title, and page content ONLY when the user explicitly clicks the toolbar icon, presses the keyboard shortcut, or clicks the right-click menu item. Used instead of `tabs` or `<all_urls>` so browsing history is never read in the background. |
| `scripting` | permissions | Runs a single read-only metadata extractor on the active tab after explicit user invocation to collect the live URL, content type, meta description, meta keywords, site name, rendered headings, and a short snippet of rendered text (hidden text is skipped) so folder matching works accurately even when page titles are generic. |
| `storage` | permissions | Stores user preferences, last-used folder ID (from explicit non-private saves only), and compact domain-to-folder selection counts with a per-site use-order counter strictly in local browser storage (`chrome.storage.local`), plus ephemeral non-private `chrome.storage.session` records (30-min cluster Undo recovery journal holding SHA-256 hashes of URLs and of created titles, never raw URLs or titles, and 30-second single-use tab-ID handles for fallback right-click windows, automatically cleared on browser exit). Never uses cloud sync storage. |
| `contextMenus` | permissions | Adds one "Save with Bookmark Pilot…" entry to the page right-click menu that opens the interactive review dialog (never saves without confirmation). |
| `http://localhost/*`, `http://127.0.0.1/*` | optional_host_permissions | Zero host permissions are requested at install time. Requested only for the one configured loopback host (the browser grants every port on that host; the extension only contacts the configured server URL) when a user explicitly tests or enables optional local model server refinement in Settings. Non-loopback URLs, HTTPS/credentials/queries, HTTP redirects, unknown aliases, and identifiable `:cloud` / `remote_host` models are blocked in code. |

## Privacy & Data Use

### Data Collection & Handling

**Does the developer collect or transmit user data off-device?** No. Bookmark Pilot has no developer servers, analytics, or third-party trackers.

**Local browser data accessed on demand:**
- **Website content (active tab only):** Active page URL, title, meta description, meta keywords, site name, rendered headings, and a snippet of rendered text (hidden text is skipped) are read transiently in memory on user invocation to suggest folders and clean titles. Bookmark Pilot never invokes browser authentication, password, or geolocation APIs; however, if you explicitly invoke Bookmark Pilot on a webpage displaying personal, health, financial, communication, location, or authentication-related text, that visible webpage text may be read incidentally in memory solely to rank bookmark folders—never collected, retained, or transmitted by the developer.
- **Optional local loopback server (off by default):** If you explicitly opt into a user-managed local loopback server (`http://localhost` or `http://127.0.0.1`), Bookmark Pilot sends only the page hostname (no path/query/fragment), title, meta description, up to 3 rendered headings, and candidate folder paths/counts by default (page snippet and up to 3 sample bookmark titles per candidate folder are opt-in), with best-effort client-side redaction of common URI, `www.`, bare host/path (`example.com/…`), query/slash-path, and email-address patterns (plain prose or unusual tokens inside visible page text cannot be guaranteed to be identified automatically; phone, card, and account numbers are not detected). Any server-side logging or downstream routing performed by your local server software (for example, remote proxies or LM Studio Link) is controlled by you, not by the developer.
- **Bookmarks & user activity:** Bookmark tree is read locally on demand; deliberate non-private domain-to-folder selection counts are stored locally in `chrome.storage.local` (clearable anytime in Settings; never recorded in Private windows). Ephemeral non-private session records in `chrome.storage.session` hold only SHA-256 hashes of URLs and of the titles Organize created, bookmark/folder IDs, the new folder’s parent ID, and original bookmark positions for 30-min cluster Undo recovery and 30-sec single-use `{ tabId, windowId, expiresAt }` fallback handles (cleared on browser exit). Saved bookmarks are written to the browser's own bookmark tree and follow browser-managed sync settings.

| Data Type | Accessed Locally in Browser? | Collected or Shared by Developer? | Notes & Downstream Boundary |
|-----------|------------------------------|-----------------------------------|-----------------------------|
| Personally identifiable / Health / Financial / Communications info | Only incidentally if rendered as text on an active webpage the user explicitly bookmarks | No (never collected, stored remotely, or shared by developer) | Transiently read solely as active webpage text for local ranking; optional loopback server routing/logging is controlled by the user |
| Authentication / Location info | Never queried via browser auth/geolocation APIs; only incidentally if displayed as plain rendered text on an active webpage the user bookmarks | No (never collected or shared by developer) | URL credentials/paths/queries/fragments are stripped and common URI/www/host-path/query-path/local-address and email patterns receive best-effort redaction before any optional loopback prompt |
| Web history | Not enumerated: there is no `history` or `tabs` permission, so the browsing-history database is never read. Bookmark Pilot handles only the active tab’s URL when you invoke it, the URLs of your saved bookmarks (compared locally to match folders), and per-site counts of folders you deliberately chose | No | URLs are matched locally in memory; per-site counts are stored in `chrome.storage.local` (never from Private windows, clearable in Settings); session Undo keeps URL hashes only |
| User activity | Local only (deliberate non-private domain→folder counts and per-site use-order counters in `chrome.storage.local`; hashed Undo records in `chrome.storage.session`) | No | Improves future folder ranking locally and supports Undo; clearable in Settings |
| Website content | Local only (active tab metadata on user invocation) | No | Ranks bookmark folders and suggests clean titles; optional loopback server transmission is off by default and user-controlled |

### Data Use Certification
- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes
- [x] Adheres to Chrome Web Store User Data Policy including Limited Use requirements

## Privacy Policy

**Privacy Policy URL** [REQUIRED]
`https://ianonymous3000.github.io/bookmark-pilot/privacy.html` *(served by GitHub Pages from `docs/` on `main`; confirm it returns HTTP 200 before submitting)*

## Distribution

**Visibility**: Public
**Regions**: All regions

## Developer Info

**Publisher Name** [REQUIRED]
`iAnonymous3000`

**Contact Email** [REQUIRED]
Set and verified in the Chrome Web Store developer dashboard (deliberately not recorded in this repo)

**Support URL / Email** [RECOMMENDED]
`https://github.com/iAnonymous3000/bookmark-pilot/issues`

**Homepage URL** [RECOMMENDED]
`https://github.com/iAnonymous3000/bookmark-pilot`

## Version History

| Version | Date | Changes | Status |
|---------|------|---------|--------|
| 1.0.0 | 2026-11-30 | Initial production candidate: built-in multilingual ranking, exact-URL editing, selectable loose-bookmark clustering with lock-owned Undo recovery, Private window isolation, loopback-only optional local model server with redirect/cloud-model blocking, URI redaction, and synthetic verification. | Not ready — confirm the current Store category and the private dashboard privacy answers before submitting |

## Review Notes

### Reviewer Testing Guide
1. Install the extension and open any public article or documentation page.
2. Click the **Bookmark Pilot** icon (or press `Alt+Shift+D` / `Option+Shift+D`) or right-click → **Save with Bookmark Pilot…**.
3. Confirm the popup opens cleanly without hidden controls visible, shows relevant folder suggestions (or a new-folder idea on a new topic), and saves to the chosen folder.
4. Re-open on the exact same URL to verify **Bookmarked** state (Edit/Move/Remove), and open a different `#hash` route on the same page to verify it treats the second route as a distinct bookmark rather than overwriting the first.
5. Open **Settings** to verify Built-in browser engine works with zero host permissions, and that optional loopback access (`http://localhost/*` or `http://127.0.0.1/*`) is requested only when explicitly testing or enabling a local model server.

### Known Issues / Limitations
- Brave's internal pages (`brave://…`) restrict extension access to tab metadata; Bookmark Pilot detects this cleanly and explains why the page cannot be captured.
- Optional local model refinement depends on a user-run loopback server (such as Ollama, LM Studio, or llama.cpp), whose own logging and remote-routing settings remain under the user's control.
