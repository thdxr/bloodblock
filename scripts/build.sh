#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BLOOD="${BLOOD:-blood}"
cd "$ROOT"

echo "==> checking & testing Blood sources"
"$BLOOD" check --all-errors
"$BLOOD" test --engine native

echo "==> building freestanding zero-import WASM (extension/bloodblock.wasm)"
"$BLOOD" build bloodblock.bw_call \
  -o extension/bloodblock.wasm \
  --emit cdylib \
  --target wasm32-unknown-unknown \
  --opt z \
  --lto full

if [[ -n "${BLOOD_WEB_DIR:-}" ]]; then
  echo "==> syncing blood-web runtime bundles from $BLOOD_WEB_DIR/js"
  cp "$BLOOD_WEB_DIR/js/blood-boot-prod.min.js" extension/
  cp "$BLOOD_WEB_DIR/js/blood-host.min.js" extension/
  cp "$BLOOD_WEB_DIR/js/blood-net.min.js" extension/
fi

ls -lh extension/bloodblock.wasm
