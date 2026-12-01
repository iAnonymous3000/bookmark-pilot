# Privacy Policy for Bookmark Pilot

**Last updated:** November 30, 2026

Bookmark Pilot is designed to organize your bookmarks locally in your browser. The developer operates no cloud backend, no user accounts, no analytics, and no tracking infrastructure, and never receives, collects, sells, or shares your personal data.

## 1. Chrome Web Store User Data Policy & Limited Use Disclosure

Bookmark Pilot’s access to and use of information received from browser APIs adheres to the Chrome Web Store User Data Policy, including the Limited Use requirements. Data is used strictly to provide user-facing bookmark folder suggestions, title cleanup, and bookmark organization inside the extension.

## 2. What Data Bookmark Pilot Accesses Locally

- **Your bookmark folders and saved bookmarks:** Read locally from your browser when you open Bookmark Pilot so the built-in browser engine can rank matching folders and detect exact duplicates or loose bookmark clusters. Saved bookmark URLs are compared with the current page locally; Bookmark Pilot does not read your browsing history.
- **Active webpage metadata (on demand only):** When you click the Bookmark Pilot toolbar icon, press its keyboard shortcut, or choose its right-click menu item, Bookmark Pilot reads the active tab’s URL, title, meta description, meta keywords, site name, rendered headings, and a short snippet of rendered page text in memory to suggest folders and a clean title. Text the page does not render (for example collapsed or hidden sections) is skipped. Bookmark Pilot never invokes browser authentication, password, or geolocation APIs; however, if you invoke Bookmark Pilot on a webpage displaying personal, financial, health, location, or authentication-related text, that rendered webpage text is read incidentally in memory solely for ranking and is never collected by the developer; extension-managed transient page text is discarded when the popup closes.
- **Extension settings and local folder habits:** Your preferences, most recently chosen destination folder (from explicit non-private saves only), compact counts of which folders you intentionally choose for specific hostnames, and a use-order number per hostname (a counter, not a time) that keeps the 500 most recently used sites are saved locally in `chrome.storage.local`.

## 3. Storage & Browser Bookmark Sync

- **Extension-managed local storage (`chrome.storage.local`):** All Bookmark Pilot settings, last-used folder ID (from explicit non-private saves only), learned domain-to-folder counts, and their use-order counters are stored exclusively in local browser storage. Bookmark Pilot does not use `chrome.storage.sync` and never sends data to any developer server.
- **Ephemeral session storage (`chrome.storage.session`, non-private windows only):** Bookmark Pilot stores two short-lived, in-memory session records that are cleared automatically when you close your browser (and never written from Private windows):
  - *Cluster Undo journal (30-minute TTL, capped at 20 entries):* stores SHA-256 hashes of URLs and of the titles of the folder and page bookmark it created (never the URLs or titles themselves), bookmark/folder IDs, the new folder’s parent folder ID, and each moved bookmark’s original position, so you can undo a recent loose-bookmark cluster move even if the popup closes or crashes mid-move. Undo restores the original order and removes the folder and page bookmark it created, but only while they are unchanged: anything you have renamed, moved, or added to since is kept.
  - *Fallback review handle (30-second TTL, single-use):* if you right-click a non-private page and the browser cannot open the toolbar popup directly, stores only `{ tabId, windowId, expiresAt }` (no URL or page title) under an opaque token deleted immediately when the review window opens or fails to open.
- **Browser-managed bookmarks:** When you save, rename, move, or organize a bookmark, Bookmark Pilot writes that bookmark into your browser’s native bookmark tree. Saved bookmarks persist in your browser profile and follow your browser’s own bookmark sync settings (if you have enabled browser sync).

## 4. Private / Incognito Windows

When opened in a Private or Incognito window, Bookmark Pilot uses its built-in browser engine strictly in memory:
- It never records domain habits or last-used folder IDs to extension storage.
- It never forwards Private tab content to any optional local model server.
- Note that if you explicitly save a bookmark in a Private window, the browser itself stores that bookmark in your bookmark tree as expected.

## 5. Optional Local Model Server Connection

By default, Bookmark Pilot uses only its built-in browser engine and requires zero host permissions. If you explicitly opt in to **local server refinement** in Settings and grant optional permission for your chosen loopback host (`http://localhost/*` or `http://127.0.0.1/*`). Brave grants this permission for every port on that host; Bookmark Pilot only ever contacts the one server URL you configure:

- **Default minimized payload:** Sends only the page hostname (no URL path, query string, credentials, or hash fragment), page title, meta description, up to 3 rendered headings, and writable candidate folder paths and counts, applying best-effort client-side redaction to common URI schemes (`https://`, `ftp://`, `file://`, `mailto:`, etc.), `www.` links, bare host/path links such as `example.com/reset?token=…` (reduced to the host name), query, slash and fragment paths, local addresses such as `localhost:8080/…` or `127.0.0.1/…`, and email addresses. Because client-side pattern redaction is best-effort, plain prose or non-standard tokens appearing inside rendered webpage text cannot be guaranteed to be identified automatically; phone numbers, card or account numbers, and other personal details written as plain text are not detected. Historical bookmark titles and page body text are **not** sent by default.
- **Optional extended context (off by default):** Only if you check *“Include page snippet & sample folder bookmark titles”* in Settings will the request also include a bounded 320-character snippet of rendered page text and up to 3 sample bookmark titles per candidate folder, passed through the same best-effort redaction.
- **Transport safeguards & daemon boundaries:** Bookmark Pilot enforces plain HTTP loopback URLs, blocks HTTP redirects, verifies model identity against the server catalog (rejecting identifiable `:cloud` / `remote_host` models and unknown aliases), revalidates live consent, configured model, and allowed fields before every content POST (including format-fallback retries), and aborts pending requests immediately if you close the popup, revoke permission, or disable refinement. However, your local inference server (such as Ollama, LM Studio, or llama.cpp) is third-party software under your control and manages its own server logs and downstream network routing (for example, remote proxies or LM Studio Link).

## 6. Third-Party Services & Data Sharing

Bookmark Pilot includes no developer-operated cloud services, analytics, advertising SDKs, or crash reporters. The developer never collects, sells, or shares your data with third parties. The only optional external software integration is a user-configured loopback model server (Section 5), which is off by default and governed by the user’s own local server configuration.

## 7. Data Retention and Your Controls

- Clear all locally stored domain habits (with their use-order counters) and last-used folder state anytime via **Bookmark Pilot → Settings → Clear local learning data**.
- Revoke optional loopback host access anytime via **Bookmark Pilot → Settings → Revoke access** (or your browser’s extension permissions page).
- Uninstalling Bookmark Pilot automatically deletes all extension-managed settings and local learning data.

## 8. Changes to This Policy

If Bookmark Pilot’s data practices ever change, this privacy policy will be updated with a new “Last updated” date before publishing an updated version.

## 9. Contact

For privacy questions or support, open an issue at [github.com/iAnonymous3000/bookmark-pilot/issues](https://github.com/iAnonymous3000/bookmark-pilot/issues). Issues are public, so please don’t include personal details or bookmark contents.
