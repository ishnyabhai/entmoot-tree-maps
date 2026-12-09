# Entmoot Engineering Progress & Context Log

Living handoff document capturing completed milestones, verified `SaitoTech/saito` codebase facts, architectural decisions, and immediate next steps.

---

## Current Status (2026-12-08)

| Phase | Scope | Status |
| --- | --- | --- |
| **Phase 0** | Clone & pin `SaitoTech/saito`, verify ModTemplate/RustScript/NFT/ATR/SQLite, structure repo | **Done** |
| **Phase 1A (Backend)** | On-chain schema, Blake3+secp256k1 crypto, SQLite WAL+R\*Tree+FTS5, ALTCHA PoW, media store, SSE, headless Saito L1 relay + E2E tests | **Done** |
| **Phase 1B (Frontend)** | Standalone `web/` SPA (Preact + Vite + TypeScript + plain CSS + MapLibre GL JS + OpenFreeMap + silent key + GPS/HEIC/EXIF-strip pipeline + search/sort/filter) | **Done** |
| **Phase 2 (Identity & Admin)** | Crowdsourced species autocomplete, live Bound-UTXO NFT tracking, Pattern 1 Editable Username NFTs (`entmoot-handle`), WebAuthn PRF Passkey backup, Modtools + pubkey-signed `/admin` panel | **Done** |
| **Phase 3 (Permissioned Lists)** | Tier 2 Private E2E (AES-256-GCM + ECDH + key-epoch revocation + encrypted photos), Tier 4 Curated Public, Tier 3 Club Pass-Gated Split NFT (`entmoot-list`) + RustScript (`CHECKOWNNFTWHERE`), plain-English List UI | **Done** |
| **UI Polish (Zen Minimalism)** | Warm botanical paper theme (`#faf9f5` glass), monochrome SVG icons (`Icons.tsx`), airy bottom dock (`Trees` / GPS / `+ Add`), editorial serif titles, hairline metadata rows, progressive disclosure on forms/details/recovery; visually verified at `390×844` & `1280×800` | **Done** |
| **Read/Write Separation** | Independent Read (`Everyone`, `Club Pass Holders`, `Invited Only`) vs Write (`Only Me`, `Approved Editors`, `Anyone who can view`) policies, `can_write` API flag, inline `Read-only` dock badge, unified Manage Access UI (`Reader` ↔ `Editor` toggle & allowlist editor management) | **Done** |
| **Phase 4 (VPS Deploy & Swarm)** | Trustless peer hydration CLI (`scripts/sync-peer.cjs` with signed list/profile/tree envelope verification + SHA-256 photo mirroring), lean VPS bundle builder (`scripts/build-vps-bundle.sh`), `deploy/Caddyfile`, `deploy/nginx.conf`, `deploy/entmoot.service`, `deploy/entmoot.env.example`, online `deploy/backup.sh`, and `.github/workflows/ci.yml` | **Done** |
| **Mainchain Hardening & Docs** | Production `config/options.mainnet.conf` (`saito.io:443` full sync), `ENTMOOT_MAINCHAIN_REQUIRED=1` & `ENTMOOT_TX_FEE_NOLAN`, `confirmed_block` tracking on `onConfirmation` + UI display, and `advice.md` Saito module design philosophy guide | **Done** |
| **Phase 5 (Field Readiness & Lists Polish)** | Multi-holder Split NFT `nft_holders` table + on-chain `POST /lists/grant-pass`, compact 1-screen segmented List Create UX, 1-tap `Lists` dock button, multi-list map overlay, shareable `?tree=`/`?list=` deep links, installable PWA (`manifest.webmanifest` + `icon.svg`), IndexedDB offline field outbox (`offline-queue.ts`), `Local Name` + `Currently flowering` phenology, quick inline **Update Status** + formatted **Observation History** (`Last flowered` / `Last fruited` + attribute diffs), and 1-tap RFC-4180 CSV export for single trees, directories, and full lists (including decrypted Private lists + backend `?format=csv`) | **Done** |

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
- **Clear, jargon-free Private & Permissioned List UX (Phase 3):**
  - Use plain-English names, icons, and 1-sentence privacy explanations instead of crypto jargon: **Public Map** (open to everyone), **Private · Encrypted** (only you & invited members; server-blind zero-knowledge), **Club · Pass-Gated** (unlockable by transferable pass; explicitly notes serving-node visibility), and **Curated Public** (public read, approved writers).
  - Show an unmistakable active-list badge in both the map header and the **Add Tree** form header (`🔒 Adding to Private list: "..." — encrypted on device`) so users never accidentally publish a private tree to the Public Map.
  - Distinct map pin colors per list visibility (emerald = public, violet = private E2E, amber = pass-gated) when overlaying lists.

- **Git workflow:** Commit frequently at every cohesive milestone with meaningful, descriptive commit messages.

---

## Verified Test Suites

- **Unit tests (`node --test mod/entmoot/test/*.test.js`):** 29/29 passing (~240 ms) — schema canonicalization & validation (`local_name`/`flowering`/`fruiting` RFC-4180/formula-safe `toCsv`, revision history snapshots), Blake3+secp256k1 signing, R\*Tree bbox, FTS5 search, sorting, crowdsourced species autocomplete, Bound-UTXO 3-slip NFT parsing, multi-holder Split NFT (`nft_holders`) tracking, transferable Username NFT ownership (`slip2` transfer moves edit rights), admin pubkey challenge-response + loopback guard, signed viewer bearer auth (anti-spoof), independent Read vs Write access enforcement & `can_write` accuracy, trustless peer swarm sync (`sync-peer.cjs` verifying signatures + mirroring photos + rejecting forged envelopes), mainchain `confirmed_block` upgrade on `onConfirmation`, Tier 2 private membership isolation, Tier 4 curated allowlist, Tier 3 RustScript `CHECKOWNNFTWHERE` + Split NFT gating, opaque encrypted media, revision chains, soft-delete audit log, Modtools, ALTCHA PoW.
- **Boot smoke test (`./scripts/verify-boot.sh`):** Passes.
- **Live E2E test (`node scripts/verify-e2e.cjs`):** 10/10 stages passing against a real single-module headless Saito node (`277 MB` dev `ts-node` RSS): boot, media upload/fetch, ALTCHA PoW + replay block, Saito L1 `tree_upsert`, R\*Tree GeoJSON + FTS5 + species autocomplete, Username NFT claim + zero-fee rename (`@treebeard -> @fangorn`), admin pubkey auth + overview + Modtools hide/restore + signed mod list, signed viewer bearer auth + Phase 3 Club Split NFT pass gating (`403`/`200`) + multi-holder `POST /lists/grant-pass` (`200/200`) + live `sync-peer.cjs` peer hydration (`0` rejected) + encrypted media store, `409` unauthorized edit + `rev=2` SSE delivery, and `rev=3` soft-delete audit trail.
- **Client E2E crypto verification:** Verified browser `secp256k1` ECDH X-coordinate + AES-256-GCM multi-epoch `ListKeyring` wrap/unwrap round-trip (remaining members retain prior epoch keys after revocation so older trees stay readable while removed members are locked out of new trees).
- **Frontend build (`npm --prefix web run build`):** `tsc --noEmit` + Vite production build pass with 0 errors in ~1s (`index.js` = `66.51 KB` gz including all Phase 1–5 UI, offline outbox, multi-list overlays, deep links, SVG icons & crypto; `index.css` = `13.17 KB` gz; `maplibre` chunk = `283.72 KB` gz).
- **Live browser verification (Zen UI + Lists & Phase 5 pass):** Verified at both mobile (`390×844`) and desktop (`1280×800`) against live headless Saito node + Vite dev server: `0` console/page errors, `0` horizontal overflow, 1-screen Private & Club list creation, live Read/Write plain-English summary, Club Pass seat management, multi-list overlay toggle, and `?list=` deep-link reload.

---

## All Core Phases Complete — Optional Future Enhancements

1. **Self-hosted PMTiles vector basemap escape hatch:** Only if OpenFreeMap ever throttles or offline field maps are needed.
2. **Saito Vault / Store UI interoperability:** Optional if users later want to browse `entmoot-handle` / `entmoot-list` NFTs inside Saito's stock Vault UI.
3. **Photo EXIF & offline queue sync:** Queue tree submissions in IndexedDB when completely offline in deep forest and auto-broadcast once signal returns.

---

## Quick Resume Checklist
- **Run unit tests:** `node --test mod/entmoot/test/*.test.js` (`27/27` passing)
- **Run full live Saito E2E:** `node scripts/verify-e2e.cjs` (ensure `:12101` is free first)
- **Start local stack:** `NODE_OPTIONS="--max-old-space-size=512" npm --prefix saito/node start` + `npm --prefix web run dev`
- **Build \$5 VPS bundle:** `./scripts/build-vps-bundle.sh` (`~8.1 MB` output in `dist/vps-bundle/`)
- **Push to GitHub when ready:** `git push -u origin main`
