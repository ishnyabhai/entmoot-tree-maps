# Entmoot Engineering Progress & Context Log

Living handoff document capturing completed milestones, verified `SaitoTech/saito` codebase facts, architectural decisions, and immediate next steps.

---

## Current Status (2026-12-08)

| Phase | Scope | Status |
| --- | --- | --- |
| **Phase 0** | Clone & pin `SaitoTech/saito`, verify ModTemplate/RustScript/NFT/ATR/SQLite, structure repo | **Done** |
| **Phase 1A (Backend)** | On-chain schema, Blake3+secp256k1 crypto, SQLite WAL+R\*Tree+FTS5, ALTCHA PoW, media store, SSE, headless Saito L1 relay + E2E tests | **Done** |
| **Phase 1B (Frontend)** | Standalone `web/` SPA (Preact + Vite + TypeScript + plain CSS + MapLibre GL JS + OpenFreeMap + silent key + GPS/HEIC/EXIF-strip pipeline + search/sort/filter) | **Done** |
| **Phase 2 (Identity & Admin)** | Pattern 1 Editable Username NFTs (`entmoot-handle`), live `slip2` NFT ownership tracking, WebAuthn PRF Passkey backup, Modtools + lightweight `/admin` panel | **Next** |
| **Phase 3 (Permissioned Lists)** | Tier 2 Private E2E (AES-256-GCM + ECDH + key-epoch revocation), Tier 4 Curated/Guild lists, Tier 3 Split NFT (`entmoot-list`) + RustScript (`CHECKOWNNFTWHERE`) | Pending |
| **Phase 4 (VPS Deploy)** | CI-only build, strip unused `saito/node/mods/*` & `rust/`, Nginx/Caddy + TLS, systemd memory caps, Cloudflare R2 media/backup sync, PMTiles escape hatch | Pending |

---

## Verified `SaitoTech/saito` Codebase Facts (Pinned `prod` @ `ad0f86b63`)

Keep these verified facts in mind when modifying backend/NFT/crypto code:

1. **Single-module headless boot works with zero webpack:**
   - `config/modules.config.js` uses `core: ['entmoot/entmoot.js']` and `lite: []`.
   - `saito/node/apps/server/index.ts` loads `mods_config.core` directly via `ts-node` without requiring `Archive`, `Vault`, `Arcade`, or any browser build.
   - `saito/node/lib/saito/storage.ts` guards Archive calls with `if (archive_mod)`.
   - Real measured `ts-node` dev RSS with `Entmoot` + Saito Rust/WASM running: **`277 MB`** (even lower once pre-compiled JS runs in prod without `ts-node`).

2. **Symlink `require()` resolution gotcha:**
   - When `saito/node/mods/entmoot` is symlinked to `mod/entmoot`, Node resolves relative `require()` paths from the realpath `mod/entmoot/`.
   - Both `mod/entmoot/entmoot.js` (`ModTemplate`) and `mod/entmoot/lib/crypto.js` (`blake3`, `secp256k1`, `base-58`) include clean fallbacks so they work identically when symlinked in dev, run from tests, or copied into `saito/node/mods/entmoot/` on a VPS.

3. **Real-time push MUST use SSE, not custom WebSocket paths on port 12101:**
   - `saito/node/lib/saito/core/server.ts` (`initializeWebSocketServer`, lines 101–115) calls `socket.destroy()` on any WebSocket `upgrade` path other than `/wsopen`.
   - Therefore Entmoot uses **Server-Sent Events (`GET /api/entmoot/events`)** on Express — works cleanly over HTTP/1.1, HTTP/2, HTTP/3, Nginx, and Caddy with zero Saito core modifications.

4. **Exact `saito-core` cryptographic conventions (`saito/rust/saito-core/src/core/util/crypto.rs`):**
   - **Public keys:** 33-byte compressed `secp256k1` point encoded in Base58, **strictly 44 characters** (rejection-sampled at generation time — the browser key generator in `web/` MUST enforce `.length === 44`).
   - **Signatures:** 64-byte compact ECDSA (`serialize_compact()`, 128 lowercase hex chars) over **`blake3(utf8(canonicalJson(data)))`**. Matches `app.crypto.signMessage` / `app.crypto.verifyMessage` byte-for-byte.
   - **ECDH (for Tier 2 key wrapping):** 32-byte X coordinate of the secp256k1 shared point.

5. **Exact Saito Bound-UTXO NFT & RustScript mechanics (`nft.rs`, `SAITO-APPLICATIONS-NFTS-AND-SCRIPTING.md`, `SAITO-APPLICATIONS-PAY-TO-SCRIPT-HASH.md`):**
   - An NFT is 3 consecutive slips in `TransactionType::Bound`:
     - `slip1` (`Bound`): `amount` = quantity (`> 0`), `public_key` = immutable creator.
     - `slip2` (`Normal` or `ATR`): `amount` = SAITO deposit in nolans (`>= 0`, governs ATR rebroadcast), `public_key` = current owner.
     - `slip3` (`Bound`): `amount = 0`, `public_key` = 33-byte `nft_id` (bytes `0..17` origin UTXO coords; bytes `17..33` 16-byte UTF-8 `nft_type`).
   - Planned `nft_type` labels: `entmoot-handle` (14 bytes) and `entmoot-list` (12 bytes).
   - **Important:** `CHECKOWNNFT` does NOT check `nftid` by itself! Tier 3 access scripts MUST use **`CHECKOWNNFTWHERE`** (filtering `creator` and `type`) + **`CHECKFIELD`** on `__opcodes.checkownnftwhere.nft_id` when pinning a specific NFT id.
   - RustScript evaluation (`app.core.scripting.hash`, `mergeWitness`, `evaluateWithTransaction`) and NFT minting (`app.wallet.createMintNFTTransaction`) live directly in `saito-core` — `mods/vault` and `mods/archive` are NOT required unless cross-app Saito Vault/Store UI interoperability is desired later.

6. **Live ATR constants (`configuration.rs`, `block.rs`):**
   - Default `genesis_period = 80640` blocks (`NOLAN_PER_SAITO = 100_000_000`).
   - Rebroadcast persistence is dynamic per slip (`atr_payout_for_slip > tx_size * previous_block_avg_fee_per_byte`), no hardcoded 60k SAITO floor.

7. **SQLite R\*Tree + FTS5 without extra native addons:**
   - Local Node `v26.10.0` built-in `node:sqlite` (`3.53.4`) AND Saito's bundled `sqlite3` (`3.44.2`) both report `ENABLE_RTREE = 1` and `ENABLE_FTS5 = 1`.
   - `mod/entmoot/lib/database.js` uses `node:sqlite` (`DatabaseSync`, WAL mode) — zero extra C++ native builds required.

---

## Locked-In Design Decisions

- **Workspace layout:** Gitignored `saito/` + `scripts/setup.sh` pinning commit `ad0f86b63` + tracked `config/modules.config.js` + symlinked `mod/entmoot/`.
- **Minimalism:** Single `entmoot` core module only; no redundant Saito apps (`arcade`, `redsquare`, `vault`, `archive`, etc.).
- **Query & browse features:** First-class support for spatial bbox (R\*Tree GeoJSON), full-text prefix search across tree name/species/description/tags/author handle (FTS5), filtering by `list` / `author` / `species` / `tag`, and sorting by `author` / `name` / `species` / `newest` / `oldest`.
- **Frontend stack (`web/`):** Preact + Vite + TypeScript + plain CSS (ultra-lightweight ~4 KB gz UI runtime alongside MapLibre GL JS + OpenFreeMap).
- **Mobile-first web UI:** Designed for field use on phones from day one (`100dvh` full-bleed map, `env(safe-area-inset-*)` notch/home-bar padding, thumb-friendly bottom sheets on mobile adapting to a side panel on desktop, `>= 44px` touch targets, `16px` form inputs to prevent iOS Safari zoom, one-handed GPS + draggable trunk pin).
- **Backend Admin GUI (Phase 2):** Custom lightweight `/admin` panel built inside `entmoot` (NOT `mods/admin`), authenticated strictly by signed admin `secp256k1` pubkey challenge-response **plus** an optional localhost-only toggle (`ENTMOOT_ADMIN_LOCALHOST_ONLY=1`) for node health, config, Modtools, and sponsor-wallet monitoring.
- **Production photo storage:** Local VPS disk only (content-addressed flat binaries in `data/entmoot/media`, served directly by Nginx/Caddy — ~66k compressed trees on 20 GB, zero R2 SDK bloat).
- **Species autocomplete:** Crowdsourced autocomplete queried from already-mapped trees (`GET /api/entmoot/species`) + free text (zero static catalog bundle bloat).

---

## Verified Test Suites

- **Unit tests (`node --test mod/entmoot/test/*.test.js`):** 13/13 passing (~240 ms) — schema canonicalization & validation, Blake3+secp256k1 signing, R\*Tree bbox, FTS5 search, sorting, revision chains, unauthorized edit rejection, soft-delete audit log, Modtools hide/unhide, Tier 2 zero-knowledge isolation, ALTCHA PoW + replay block, media magic-byte + SHA-256 verification.
- **Boot smoke test (`./scripts/verify-boot.sh`):** Passes.
- **Live E2E test (`node scripts/verify-e2e.cjs`):** 6/6 stages passing against a real single-module headless Saito node (boot, media upload/fetch, ALTCHA PoW + replay block, Saito L1 `tree_upsert` broadcast, R\*Tree GeoJSON + FTS5 query, 409 unauthorized edit block + `rev=2` SSE delivery, `rev=3` soft-delete with preserved revision audit trail).
- **Frontend build & cross-layer crypto (`npm --prefix web run build`):** `tsc --noEmit` + Vite production build pass with 0 errors in ~1s (`index.js` = `51.15 KB` gz, `index.css` = `12.53 KB` gz, `maplibre` chunk = `283.72 KB` gz). Cross-layer test verified 5/5 browser-signed (`@noble/secp256k1` + `@noble/hashes/blake3`) 44-char Saito keypairs pass `mod/entmoot/lib/crypto.js::verifyCanonical`.
  - **Gotcha caught & fixed:** `@noble/secp256k1` v2 requires setting `secp.etc.hmacSha256Sync = (k, ...m) => hmac(sha256, k, secp.etc.concatBytes(...m))` for synchronous signing (configured in `web/src/lib/identity.ts`).

- **Live browser verification (`http://localhost:5173` on 1280x800 desktop & 390x844 mobile):** Passed all 6 checks — OpenFreeMap tiles, crosshair pin drop, Saito L1 `POST /api/entmoot/tx` (201) + revision history, FTS5 search & directory sorting, silent 44-char key modal, 0 console errors, zero horizontal overflow on mobile. Fixed SSE reconnect churn on filter edits, mobile FAB attribution clearance, sticky Add Tree footer, and filter tray z-index.

---

## Immediate Next Steps (Phase 2 — Identity, Username NFTs, Modtools & `/admin`)

1. **Crowdsourced species autocomplete (`GET /api/entmoot/species`):** Lightweight autocomplete sourced from already-mapped trees + free text.
2. **Live Bound-UTXO NFT tracking in `mod/entmoot`:** Watch `TransactionType::Bound` transactions in `onConfirmation` for `entmoot-handle` and `entmoot-list` types to track live `(utxokey1, utxokey2, utxokey3, owner_pubkey, quantity)` in `nft_tracking`.
3. **Pattern 1 Editable Username NFTs:** Server-sponsored `createMintNFTTransaction(BigInt(1), deposit, txmsg, fee, userPubkey, 'entmoot-handle')` behind high-difficulty ALTCHA PoW + enable `profile_update` zero-fee revisions verified against live `slip2` ownership + epoch rebroadcast job.
4. **Lightweight `/admin` panel:** Custom admin UI inside Entmoot authenticated strictly by whitelisted admin `secp256k1` pubkey signature (node health/RSS/balance, peer/config editor, Modtools hide/unhide queue, ALTCHA/rate-limit controls).
5. **WebAuthn PRF Passkey backup** alongside existing AES-GCM encrypted keyfile export/import.
