#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SAITO_NODE_DIR="${ROOT_DIR}/saito/node"
LOG_FILE="$(mktemp /tmp/entmoot-boot.XXXXXX)"

cleanup() {
  if [ -n "${SERVER_PID:-}" ] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    kill "${SERVER_PID}" 2>/dev/null || true
    wait "${SERVER_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT

cd "${SAITO_NODE_DIR}"
NODE_OPTIONS="--max-old-space-size=512" npx ts-node -T --files --project config/build/tsconfig.json ./scripts/start.ts >"${LOG_FILE}" 2>&1 &
SERVER_PID=$!

HEALTH_URL="http://127.0.0.1:12101/api/entmoot/health"
HEALTH_JSON=""

for _ in $(seq 1 40); do
  if ! kill -0 "${SERVER_PID}" 2>/dev/null; then
    echo "FAIL: Saito node exited prematurely. Log:"
    cat "${LOG_FILE}"
    exit 1
  fi
  if HEALTH_JSON="$(curl -fsS "${HEALTH_URL}" 2>/dev/null)"; then
    break
  fi
  sleep 0.5
done

if [ -z "${HEALTH_JSON}" ]; then
  echo "FAIL: Timed out waiting for ${HEALTH_URL}. Log tail:"
  tail -n 60 "${LOG_FILE}"
  exit 1
fi

RSS_KB="$(ps -o rss= -p "${SERVER_PID}" | tr -d ' ')"
RSS_MB="$((RSS_KB / 1024))"

echo "OK: ${HEALTH_JSON}"
echo "RSS: ${RSS_MB} MB (PID ${SERVER_PID})"
echo "--- Boot log highlights ---"
grep -E "Entmoot|Welcome to Saito|local module server|address:" "${LOG_FILE}" || true
rm -f "${LOG_FILE}"
