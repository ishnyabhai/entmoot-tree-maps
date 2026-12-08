#!/usr/bin/env bash
# Assemble a lean, production-ready deployment bundle for a $5/month VPS.
# Builds web/dist/ locally or in CI and strips ~95 unused Saito mods & Rust sources
# so the VPS never runs webpack or heavy Rust builds.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${1:-$ROOT_DIR/dist/vps-bundle}"

if [[ ! -d "$ROOT_DIR/saito/node" ]]; then
  echo "ERROR: saito/node not found. Run ./scripts/setup.sh first." >&2
  exit 1
fi

echo "==> Building standalone web SPA (Preact + MapLibre)..."
npm --prefix "$ROOT_DIR/web" run build

echo "==> Preparing clean VPS bundle at $OUT_DIR..."
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR/web" "$OUT_DIR/saito-node/mods" "$OUT_DIR/scripts" "$OUT_DIR/deploy"

cp -R "$ROOT_DIR/web/dist/." "$OUT_DIR/web/"

echo "==> Copying Saito Node runtime (stripping unused mods/*, web/*, docs/, tests/, data/*, logs/*)..."
rsync -a \
  --exclude 'mods/*' \
  --exclude 'web/*' \
  --exclude 'docs' \
  --exclude 'tests' \
  --exclude 'node_modules' \
  --exclude 'data/*' \
  --exclude 'logs/*' \
  --exclude '.git' \
  "$ROOT_DIR/saito/node/" "$OUT_DIR/saito-node/"
mkdir -p "$OUT_DIR/saito-node/web" "$OUT_DIR/saito-node/data" "$OUT_DIR/saito-node/logs"

echo "==> Installing single-module Entmoot backend and locked config..."
cp -R "$ROOT_DIR/mod/entmoot" "$OUT_DIR/saito-node/mods/entmoot"
rm -rf "$OUT_DIR/saito-node/mods/entmoot/test"
cp "$ROOT_DIR/config/modules.config.js" "$OUT_DIR/saito-node/config/modules.config.js"
cp "$ROOT_DIR/config/options.mainnet.conf" "$OUT_DIR/saito-node/config/options"
cp "$ROOT_DIR/config/options.mainnet.conf" "$OUT_DIR/saito-node/config/options.mainnet.conf"
cp "$ROOT_DIR/config/options.local.conf" "$OUT_DIR/saito-node/config/options.local.conf"

cp "$ROOT_DIR/scripts/sync-peer.cjs" "$OUT_DIR/scripts/sync-peer.cjs"
cp -R "$ROOT_DIR/deploy/." "$OUT_DIR/deploy/"

BUNDLE_SIZE="$(du -sh "$OUT_DIR" | awk '{print $1}')"
echo "==> Done! Lean VPS bundle ready at $OUT_DIR ($BUNDLE_SIZE, before npm ci --omit=dev)."
echo "    On your VPS:"
echo "      1. Copy $OUT_DIR to /opt/entmoot"
echo "      2. cd /opt/entmoot/saito-node && npm ci --omit=dev"
echo "      3. Configure /etc/entmoot/entmoot.env + /etc/caddy/Caddyfile + /etc/systemd/system/entmoot.service"
echo "      4. Optional swarm catch-up: node /opt/entmoot/scripts/sync-peer.cjs --peer https://seed.example.org"
