# bloodblock

A browser extension that blocks every person on X who has the string `"blood"` in their tweet.

Built in [Blood](https://github.com/anomalyco/blood) and [blood-web](https://github.com/anomalyco/blood-web), compiled to a single freestanding, zero-import `wasm32-unknown-unknown` module (`caps: []`, zero `unsafe`).

Inspired by [@forloopcodes](https://x.com/forloopcodes/status/2138660563743887470):

> software i will genuinely pay for:
>
> a browser extension that blocks every person having the string "blood" in their tweet

*(Yes, it will block `@forloopcodes` for that tweet unless you add them to the allowlist. Your own signed-in account is always skipped.)*

## Install (Chrome / Brave / Arc / Edge)

The compiled extension is checked into `extension/`, so you don't need the Blood compiler just to run it:

1. Clone this repo:
   ```sh
   git clone https://github.com/thdxr/bloodblock.git
   ```
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the `extension/` directory.
4. Open `x.com` (or click the **bloodblock** icon first to enable **Dry run** if you want to test before blocking live).

> **Note:** `bloodblock` starts **ARMED** (live blocking enabled, 1.5s delay between blocks). Toggle **Dry run** in the **Rules** tab to log and collapse matching tweets without blocking anyone.

## Features

- **Pure-Blood matching & state engine** (`src/core.blood`, `src/engine.blood`): substring matching (default `"blood"`), optional case sensitivity, whole-word mode, quoted-tweet toggle, deduplication, self-account protection, allowlist, and bounded history log.
- **`blood-web` popup UI** (`src/popup.blood`): interactive WASM island with `ARMED` / `DRY RUN` / `PAUSED` status, live counters, recent block log, configurable match string & delay (`1s` / `1.5s` / `3s` / `5s`), allowlist manager, and a live **Test a tweet** box evaluated right inside WASM.
- **One zero-import WASM binary** (`extension/bloodblock.wasm`): exports both `bw_call` (for the `blood-web` popup island) and `bb_call` (for the MV3 background service worker).
- **Rate-limited blocking with fallback** (`extension/content.js`): blocks via X's web endpoint (`POST /i/api/1.1/blocks/create.json`) using your existing session + `ct0` CSRF token with exponential backoff on `429`, and falls back to clicking the tweet's `⋯ → Block → Confirm` menu if needed.
- **Quiet timeline collapse**: replaces matched tweets with a one-line `bloodblock: blocked @handle · Show` bar.

## Architecture

```
src/
  core.blood        # matching, handle normalization, Store, evaluate_tweet, apply_cmd
  engine.blood      # @export("bb_call") stateless JSON-over-WASM ABI for the service worker
  popup.blood       # @export("bw_call") blood-web v4 popup island
  core_tests.blood  # native Blood unit tests
extension/
  manifest.json     # Manifest V3 (storage + x.com/twitter.com + wasm-unsafe-eval)
  bloodblock.wasm   # compiled Blood module (0 imports, exports bw_call + bb_call)
  background.js     # thin MV3 service worker hosting bb_call + chrome.storage.local
  content.js        # MutationObserver + tweet extraction + rate-limited block queue
  popup.html/css    # popup shell & styles
  popup-bridge.js   # bridges blood-web storage hooks to chrome.runtime
  blood-*.min.js    # blood-web v4 runtime bundles (boot-prod, host, net)
```

## Build & test from source

Requires [Blood `0.0.29`](https://github.com/anomalyco/blood/releases/tag/v0.0.29) (plus `clang` / `wasm-ld`) and [Bun](https://bun.sh) (only for `scripts/test-wasm.mjs`):

```sh
./scripts/build.sh
bun scripts/test-wasm.mjs
node scripts/test-extension.mjs
```

To point at a specific compiler binary or re-sync the `blood-web` runtime JS bundles:

```sh
BLOOD=/path/to/blood BLOOD_WEB_DIR=/path/to/blood-web ./scripts/build.sh
```

## License

MIT — free, no payment required.
