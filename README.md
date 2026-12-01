# Bookmark Pilot

Bookmark Pilot is a Brave extension. When you save a page, it shows the best bookmark folder for the page and a clean title.

Extensions cannot change the Brave bookmark bubble (`Cmd+D`). Thus, Bookmark Pilot has its own save dialog. Use it to test this user experience before a possible native version in Brave.

## How it works

Bookmark Pilot finds a folder in two steps. The first step always operates. The second step is optional.

### Step 1: Built-in ranker (no model)

- When you open the dialog, the extension reads the title, the description and the visible headings of the page.
- It compares these words with each folder path and with the bookmarks in each folder.
- It also uses the sites that you filed before. It does not record this data from Private windows.
- For 10,000 bookmarks, Step 1 takes approximately 80 ms on an Apple M4 computer.
- The extension selects a folder only if its confidence is 72% or more and the next folder is clearly lower.

### Step 2: Local model (optional)

- You can connect a model server on your computer: Ollama, LM Studio or llama.cpp. This function is off by default.
- The extension sends a list of a maximum of 24 folders to the model. The list starts with the 10 best folders from Step 1.
- The model can select only from this list.
- The model can also recommend a new folder name and a cleaner title.
- The extension sends the host name, the title, the description, a maximum of 3 headings and the folder names.
- By default, it does not send the full URL, the page text or your bookmark history.
- Settings has an option to send more: **Include page snippet & sample folder bookmark titles**.
- If you select this option, the extension also sends 320 characters of page text and 3 bookmark titles for each folder.
- The model results come after the Step 1 results. They do not change a folder that you selected.

## Privacy

- Bookmark Pilot has no servers and no telemetry.
- It has no host permissions when you install it.
- It reads a page only when you open the dialog.
- In a Private window, it does not record the sites that you file or Undo data. It does not use the model.
- Brave keeps a bookmark that you save in a Private window, as it keeps all other bookmarks.
- We did not test Tor windows separately.

For more data, read [`PRIVACY.md`](./PRIVACY.md).

## Install

1. Open `brave://extensions`.
2. Set **Developer mode** to on.
3. Click **Load unpacked**.
4. Select the `bookmark-pilot` folder.
5. Open the page that you will save.
6. Press `Option+Shift+D` (macOS) or `Alt+Shift+D` (Windows and Linux).

To change the keyboard shortcut, open `brave://extensions/shortcuts`.

## Connect a local model (optional)

1. Install a small model:
   ```sh
   ollama pull llama3.2:3b
   ```
2. Open **Bookmark Pilot → Settings**.
3. Click **Test & verify model**. The test sends only sample data.
4. If Ollama returns HTTP 403, copy the `OLLAMA_ORIGINS` command from Settings.
5. Run the command. It gives access to this extension only.
6. Stop Ollama, then start it again.
7. Select **Built-in engine + optional local server refinement**.
8. Click **Save Settings**.

> **WARNING:** Do not set `OLLAMA_ORIGINS` to `"*"`. This value lets all websites use your Ollama server.

## Known limits

- Cluster detection can miss related bookmarks if the page title has extra words, for example a site name.
- Redaction is not complete. It does not find phone numbers or card numbers.
- The local model server controls its own logs. Bookmark Pilot cannot control them.
- The project does not have a license yet.

## Development

### Requirements

- Node.js 24.5 or later. The tests use the Web Locks API (`navigator.locks`) in Node.
- It is not necessary to run `npm install`. The project has no dependencies.
- Brave, for `npm run test:browser`, `npm run assets` and the demo kit. If Brave is not in the usual location, set `BRAVE_BIN`.
- macOS, for `npm run assets`. The script uses `sips` to change the image size.
- The `zip` and `unzip` commands, for `npm run package` and `npm run check:zip`. On Windows, use WSL.

### Commands

| Command | Function |
|---|---|
| `npm test` | Runs the unit tests. |
| `npm run test:browser` | Loads the extension in headless Brave and runs 11 checks in a real browser. |
| `npm run bench` | Measures the time of Step 1 for 2,000, 10,000 and 30,000 bookmarks. Each run starts a new process. |
| `npm run audit` | Runs the draft release audit. |
| `npm run audit:release` | Runs the strict release audit. It fails if a placeholder remains. |
| `npm run package` | Runs the tests and the draft audit, then builds the release ZIP. |
| `npm run package:release` | Runs the tests and the strict audit, then builds the release ZIP. |
| `npm run check:zip` | Makes sure that the release ZIP agrees with the source and with the demo kit hash. |
| `npm run icons` | Makes the PNG icons again. |
| `npm run assets` | Makes the store images from the real extension pages. |

### After you change `src/`, `icons/` or `manifest.json`

The repository contains the release ZIP. The demo kit records the SHA-256 hash of this ZIP. The `zip` command records file times, so a build on a different computer gives a different hash.

1. Run `npm run package`.
2. Run `npm run check:zip`. The command shows the new hash.
3. Copy the hash into `EXPECTED_RELEASE_ZIP_SHA256` in `scripts/launch-brave-poc.mjs`.
4. Commit the source change, the ZIP and the hash together.

### Continuous integration

GitHub Actions runs on each push to `main` and on each pull request. It runs these checks:

- `npm test` on Node 24 and Node 26
- `npm run audit:release`
- `npm run check:zip`
- `npm run test:browser` in Chrome for Testing. GitHub runners do not have Brave.

## More information

- [`CHROMEWEBSTORE.md`](./CHROMEWEBSTORE.md): the data for the store page
- [`PRIVACY.md`](./PRIVACY.md) and [`docs/privacy.html`](./docs/privacy.html): the privacy policy
- [`review/2026-11-30/REVIEW.md`](./review/2026-11-30/REVIEW.md): the code review and its fixes
