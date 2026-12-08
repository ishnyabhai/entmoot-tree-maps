#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SAITO_DIR="${ROOT_DIR}/saito"
SAITO_NODE_DIR="${SAITO_DIR}/node"
SAITO_REPO="https://github.com/SaitoTech/saito"
# Pinned to the verified SaitoTech/saito prod commit (override with SAITO_REF=...)
SAITO_REF="${SAITO_REF:-ad0f86b63}"

if [ ! -d "${SAITO_DIR}/.git" ]; then
  echo "Cloning SaitoTech/saito into ${SAITO_DIR}..."
  git clone "${SAITO_REPO}" "${SAITO_DIR}"
  git -C "${SAITO_DIR}" checkout "${SAITO_REF}"
else
  echo "Using existing Saito checkout at ${SAITO_DIR} ($(git -C "${SAITO_DIR}" rev-parse --short HEAD))"
fi

echo "Ensuring Saito runtime data directories exist..."
mkdir -p \
  "${SAITO_NODE_DIR}/data/blocks" \
  "${SAITO_NODE_DIR}/data/state" \
  "${SAITO_NODE_DIR}/data/utxoset" \
  "${SAITO_NODE_DIR}/dist"

if [ ! -f "${SAITO_NODE_DIR}/dist/build.json" ]; then
  echo '{"build_number": "0"}' > "${SAITO_NODE_DIR}/dist/build.json"
fi

echo "Symlinking mod/entmoot -> saito/node/mods/entmoot..."
ln -sfn "${ROOT_DIR}/mod/entmoot" "${SAITO_NODE_DIR}/mods/entmoot"

echo "Copying tracked config/modules.config.js -> saito/node/config/modules.config.js..."
cp "${ROOT_DIR}/config/modules.config.js" "${SAITO_NODE_DIR}/config/modules.config.js"

if [ ! -f "${SAITO_NODE_DIR}/config/options" ]; then
  echo "Seeding local saito/node/config/options from config/options.local.conf..."
  cp "${ROOT_DIR}/config/options.local.conf" "${SAITO_NODE_DIR}/config/options"
else
  echo "Preserving existing saito/node/config/options (wallet/chain state untouched)."
fi

if [ "${INSTALL_DEPS:-0}" = "1" ]; then
  echo "Installing Saito Node dependencies..."
  (cd "${SAITO_NODE_DIR}" && npm install)
  if [ -f "${ROOT_DIR}/mod/entmoot/package.json" ]; then
    echo "Installing Entmoot module dependencies..."
    (cd "${ROOT_DIR}/mod/entmoot" && npm install)
  fi
fi

echo "Setup complete."
echo "Next: run 'INSTALL_DEPS=1 ./scripts/setup.sh' (or 'cd saito/node && npm install') before starting the headless node."
