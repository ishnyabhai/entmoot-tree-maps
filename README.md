# Entmoot

**Decentralized, permission-flexible tree mapping on Saito — engineered for a \$5/month VPS.**

Entmoot pairs a **single-module headless Saito node** (`core: ['entmoot/entmoot.js']`, `lite: []`, zero bundled Saito UI/wallet bloat) with a standalone, mobile-first web map (**MapLibre GL JS + OpenFreeMap**). Public tree metadata and photo SHA-256 digests broadcast onto Saito Layer-1 so any independent node running `entmoot` reconstructs an identical, verifiable map, while geospatial indexing (`SQLite R*Tree`), full-text search (`SQLite FTS5`), and compressed binary photos stay lean and fast on modest hardware.

---

## Architecture at a Glance

| Layer | Technology | Responsibility |
| --- | --- | --- |
| **Browser SPA** (`web/`) | Preact + Vite + TypeScript + MapLibre GL JS + OpenFreeMap | Zero-wallet UX, silent `secp256k1` identity in IndexedDB, mobile GPS + trunk pin drag, client-side HEIC decode / resize / fail-closed EXIF strip, ALTCHA PoW, AES-256-GCM encryption for private lists. |
| **Headless Module** (`mod/entmoot/`) | Node.js inside `saito/node` (`core`-only, `lite: []`) | Signature + PoW verification, Saito L1 TX relay & `onConfirmation` indexing, embedded `node:sqlite` (WAL + `R*Tree` + `FTS5`), content-addressed flat-binary media store, SSE real-time push. |
| **Saito Layer-1** | `SaitoTech/saito` (`saito-core` Rust/WASM) | Censorship-resistant broadcast bus, canonical timestamps/ordering, Bound-UTXO / Split NFTs (`entmoot-handle`, `entmoot-list`), and RustScript (`CHECKOWNNFTWHERE`) access proofs. |

---

## Repository Layout

```text
entmoot-tree-maps/
├── mod/entmoot/              # Headless Saito module (symlinked into saito/node/mods/entmoot)
│   ├── entmoot.js            # ModTemplate entry point (lifecycle + L1 relay + onConfirmation)
│   ├── lib/
│   │   ├── admin.js          # Pubkey-signed /admin auth, VPS metrics, config, Modtools export
│   │   ├── api.js            # Express REST + SSE routes (/api/entmoot/*)
│   │   ├── crypto.js         # Blake3 + secp256k1 44-char Saito keypairs & verification
│   │   ├── database.js       # Embedded SQLite WAL + R*Tree + FTS5 + revision chains + NFT index
│   │   ├── media.js          # Content-addressed WebP/JPEG/PNG store (magic bytes + SHA-256)
│   │   ├── nft.js            # Bound-UTXO 3-slip NFT parser, mint sponsor, ownership verification
│   │   ├── pow.js            # Self-hosted ALTCHA-compatible SHA-256 PoW + rate limits
│   │   ├── schema.js         # Canonical JSON & strict v1 payload validators
│   │   ├── sse.js            # Server-Sent Events live map push hub
│   │   └── viewer-auth.js    # Anti-spoof secp256k1 challenge-response viewer sessions
│   └── test/                 # Node built-in unit test suites
├── web/                      # Mobile-first Zen minimalist SPA (Preact + Vite + MapLibre GL JS)
│   └── src/
│       ├── components/       # TreeMap, SearchBar, DirectorySheet, AddTreeSheet, TreeDetailSheet, IdentityModal, ListsModal, AdminModal, Icons
│       ├── lib/              # Silent key, Passkey PRF, AES-GCM/ECDH multi-epoch keyring, Blake3+secp256k1, PoW, photo/EXIF, list-meta, API
│       └── styles/app.css    # Warm botanical glass theme & safe-area responsive bottom sheets
├── config/
│   ├── modules.config.js     # Tracked single-module headless config (lite: [])
│   ├── options.mainnet.conf  # Production Saito mainchain peer config (saito.io:443 full sync)
│   └── options.local.conf    # Local standalone Saito node template for offline dev/tests
├── deploy/                   # $5 VPS production configs (Caddyfile, nginx.conf, systemd unit, env template, online backup.sh)
├── scripts/
│   ├── setup.sh              # Clones/pins SaitoTech/saito, links mod/entmoot & configs
│   ├── build-vps-bundle.sh   # Pre-builds web/dist and strips ~95 unused Saito mods for $5 VPS deploy
│   ├── sync-peer.cjs         # Trustless swarm catch-up CLI (re-verifies secp256k1 sigs + mirrors photos)
│   ├── verify-boot.sh        # Headless boot smoke test
│   └── verify-e2e.cjs        # Full live Saito L1 + REST + Media + SSE end-to-end test
├── .github/workflows/ci.yml  # Automated backend unit tests + frontend typecheck/build
├── docs/
│   └── schema.md             # Canonical on-chain transaction schema specification (v1)
├── progress.md               # Engineering progress log & verified Saito context
├── entmoot.pdf               # Full system architecture & design document
└── saito/                    # Gitignored local SaitoTech/saito checkout
```

---

## Quickstart

### Prerequisites
- **Node.js 22.5+** (uses built-in `node:sqlite` with `ENABLE_RTREE` and `ENABLE_FTS5`)
- **Git**

### 1. Clone Saito & Wire Local Symlinks
```bash
./scripts/setup.sh
INSTALL_DEPS=1 ./scripts/setup.sh
```

`setup.sh` clones `SaitoTech/saito` at a pinned commit into the gitignored `saito/` directory, symlinks `mod/entmoot/` into `saito/node/mods/entmoot`, and copies `config/modules.config.js` (and `config/options.local.conf` if no local wallet/options exist yet).

### 2. Run Sanity Checks
```bash
# Fast unit tests (schema, Blake3/secp256k1 crypto, SQLite R*Tree/FTS5, PoW, media)
node --test mod/entmoot/test/*.test.js

# Live end-to-end test against a real single-module headless Saito node
node scripts/verify-e2e.cjs
```

### 3. Run Locally (Headless Node + Mobile-First Web UI)
```bash
# Terminal 1: Start single-module headless Saito node on :12101
cd saito/node
NODE_OPTIONS="--max-old-space-size=512" npm start

# Terminal 2: Start Vite dev server on :5173 (proxies /api/entmoot -> :12101)
npm --prefix web install
npm --prefix web run dev
```

Production static build for `web/`:
```bash
npm --prefix web run build
```

Health check: `curl http://127.0.0.1:12101/api/entmoot/health`

---

## Deploying to a \$5/month VPS & Joining the Swarm

Anyone can spin up an independent Entmoot VPS without running webpack or Rust builds on the server:

```bash
# 1. Build lean VPS bundle locally (compiles web/dist & strips ~95 unused Saito mods)
./scripts/build-vps-bundle.sh

# 2. Copy dist/vps-bundle/ to /opt/entmoot on your VPS and install production Node deps
cd /opt/entmoot/saito-node && npm ci --omit=dev

# 3. Configure admin pubkey(s), HTTPS reverse proxy (required for mobile GPS), and systemd
sudo cp /opt/entmoot/deploy/entmoot.env.example /etc/entmoot/entmoot.env
sudo cp /opt/entmoot/deploy/Caddyfile /etc/caddy/Caddyfile         # or deploy/nginx.conf
sudo cp /opt/entmoot/deploy/entmoot.service /etc/systemd/system/entmoot.service
sudo systemctl daemon-reload && sudo systemctl enable --now entmoot

# 4. Catch up historical trees, lists, profiles & photos from any existing swarm node
#    (re-verifies every secp256k1 signature and SHA-256 photo hash locally)
node /opt/entmoot/scripts/sync-peer.cjs \
  --peer https://seed.example.org \
  --db /opt/entmoot/data/entmoot/entmoot.sqlite \
  --media-dir /opt/entmoot/data/entmoot/media
```

For automated daily zero-downtime backups (atomic SQLite `VACUUM INTO` snapshot + media archive), schedule `deploy/backup.sh` via cron.

---

## HTTP & SSE API (`/api/entmoot`)

| Endpoint | Description |
| --- | --- |
| `GET /health` | Node public key, DB counts, schema version, and process RSS MB. |
| `GET /challenge` | Issues a self-hosted ALTCHA-compatible SHA-256 PoW challenge. |
| `GET /trees` | Query trees by `bbox` (R\*Tree GeoJSON), `q` (FTS5 search across name/species/tags/author), `list`, `author`, `species`, `tag`, `sort` (`author`, `name`, `species`, `newest`, `oldest`), `order`, `format` (`json`, `geojson`, `csv`), `limit`, `offset`. |
| `GET /trees/:id` | Single tree detail plus full append-only signed revision history (supports `?format=csv`). |
| `GET /species` | Crowdsourced species autocomplete (`?q=...`) ranked by mapped tree count. |
| `GET /lists` | Public, curated, Club pass-gated, and viewer's invited Private (Encrypted) lists (with authoritative `can_write`). |
| `POST /lists/mint-pass` | Mints a transferable Bound-UTXO Split NFT (`entmoot-list`) + RustScript `CHECKOWNNFTWHERE` gate. |
| `POST /lists/grant-pass` | Owner-signed Club Pass seat transfer/grant broadcast onto Saito L1 (`nft_holders` multi-holder tracking). |
| `POST /media/encrypted` & `GET /media/encrypted/:sha256` | Opaque AES-256-GCM encrypted photo blobs for Tier 2 Private (Encrypted) lists. |
| `GET /profile/:key` | Profile + Username NFT lookup by 44-char pubkey or `@handle`. |
| `GET /username/check` | Live handle format & availability check. |
| `POST /username/claim` | Sponsors a Pattern 1 `entmoot-handle` Bound-UTXO NFT mint (or dev fallback) behind PoW. |
| `GET /moderation-list` | Node-signed Modtools JSON curation list (`hidden_trees`, `hidden_authors`). |
| `POST /admin/*` & `GET /admin/*` | Pubkey-signed VPS admin dashboard (`ENTMOOT_ADMIN_PUBKEYS`, optional `ENTMOOT_ADMIN_LOCALHOST_ONLY=1`). |
| `POST /media` | Uploads a compressed WebP/JPEG/PNG binary blob verified by magic bytes and `X-Content-Sha256`. |
| `GET /media/:sha256` | Streams immutable content-addressed photos (`Cache-Control: immutable`). |
| `POST /tx` | Verifies ALTCHA PoW + schema + `secp256k1` signature, enforces revision/auth rules, wraps into a Saito L1 TX, and broadcasts. |
| `POST /auth/challenge` & `/auth/session` | Silent `secp256k1` viewer auth returning a 30-min Bearer token for Private & Club list reads. |
| `GET /sync` | Streams signed envelopes (`since=<ms>`) so any new VPS can join the swarm and re-verify history locally. |
| `GET /events` | Server-Sent Events stream pushing confirmed `tree_upsert`, `tree_delete`, and `list_upsert` events. |

---

## Documentation
- **[On-Chain Schema (v1)](docs/schema.md)** — Canonical JSON, signing rules, and all 4 transaction payloads.
- **[Saito Module Design Philosophy & Field Guide](advice.md)** — Practical advice, architecture patterns, and verified Saito gotchas for future builders & agents.
- **[Engineering Progress Log](progress.md)** — Current milestone status, verified `SaitoTech/saito` findings, and next steps.
- **[Architecture & Design Document](entmoot.pdf)** — Complete design rationale, storage/cost models, and deployment guide.
