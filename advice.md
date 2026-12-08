# Building Lean, Decentralized Apps on Saito — Advice & Design Philosophy

A field guide for future engineers and AI agents building focused, mobile-first, self-hostable Saito applications (distilled from building **Entmoot** on `SaitoTech/saito` `prod` @ `ad0f86b63`).

---

## 1. Core Design Philosophy

### Treat Saito as a Consensus Bus, Not a Monolithic Web Framework
Saito's core superpower is its Rust/WASM Layer-1 consensus engine, Bound-UTXO NFTs, RustScript access proofs, and P2P transaction propagation. Its stock browser runtime (`saito.js` webpack bundle + Arcade/RedSquare/Wallet UI) is great for Saito-native portals, **not** for focused consumer or field utilities.

Split your architecture cleanly into two planes:
1. **Headless Saito Node (`core: ['yourmod/yourmod.js']`, `lite: []`):** Runs *only* your module inside `saito/node`. No Arcade, no RedSquare, no Vault, no Archive, no Admin mod, and zero webpack builds. Your module mounts a lean REST + SSE API on Express, wraps client-signed envelopes into Saito L1 transactions, and indexes confirmed blocks in embedded SQLite.
2. **Standalone Web SPA (`web/`):** A tiny, modern frontend (e.g., Preact + Vite + TypeScript + plain CSS) talking to `/api/yourmod/*`. Users get instant load times, native mobile UX, and zero wallet popups.

### Engineer for a \$5/Month VPS from Day One
If anyone should be able to fire up a cheap VPS (1–2 GB RAM, 20 GB SSD) and join the swarm:
- **Never build on the VPS.** Compile your frontend locally or in CI (`web/dist/`), and strip all ~95 unused `saito/node/mods/*`, stock `saito/node/web/*`, `docs/`, `tests/`, and `saito/rust/` source before deploying. That turns a ~1.8 GB monorepo into an **~8 MB** deploy bundle (before `npm ci --omit=dev`).
- **Stay under 300–512 MB RAM.** Use `NODE_OPTIONS="--max-old-space-size=1024"` and systemd `MemoryHigh`/`MemoryMax` caps. A headless single-module Saito node runs around ~275 MB RSS even under `ts-node`.
- **Avoid extra infrastructure.** You do not need Postgres, Redis, Elasticsearch, or S3 for the first 100k records. Node 22.5+'s built-in `node:sqlite` (`DatabaseSync`, WAL mode) ships with **`R*Tree` (geospatial)** and **`FTS5` (full-text search)** compiled in, and content-addressed flat files on disk scale to tens of thousands of compressed images effortlessly.

---

## 2. What Goes On-Chain vs. Off-Chain

| Data | Where It Lives | Why |
| --- | --- | --- |
| Public metadata, coordinates, tags, revision pointers, list ACL manifests, username updates, photo SHA-256 digests, Bound-UTXO NFTs | **Saito Mainchain (L1)** | Small (~1–4 KB), canonical, verifiable, censorship-resistant. Every VPS watching `onConfirmation` reconstructs identical state. |
| Private encrypted metadata (`private_e2e`) | **Saito L1 (ciphertext only)** | Server sees opaque `AES-256-GCM` ciphertext and `NULL` coordinates — never plaintext locations or notes. |
| Compressed photos (WebP/JPEG/PNG) & encrypted photo blobs | **Off-chain VPS disk** | Content-addressed by SHA-256 (`Cache-Control: immutable`). Verified against on-chain SHA-256 hashes; never bloat L1 with binaries. |
| Spatial indexes (`R*Tree`), search indexes (`FTS5`), moderation hides | **Local SQLite** | Deterministic materialized views derived from on-chain events + local operator curation. |

### Design for Block Pruning & Trustless Swarm Catch-Up
Saito prunes historical blocks after `genesis_period` (default `80,640` blocks). A brand-new VPS joining the swarm next month cannot rely solely on replaying from genesis block 0.
- **Solution:** Store the exact author-signed canonical `envelope_json` for every list, profile, and record revision, and expose a paginated `GET /sync?since=<ms>` endpoint.
- Ship a one-command sync CLI (`sync-peer.cjs`) that fetches batches from any existing swarm node, **re-validates every schema and `secp256k1` signature locally** (rejecting anything forged by a malicious peer), and mirrors content-addressed media blobs verified by SHA-256. Zero trust required.

---

## 3. Hard-Won `SaitoTech/saito` Gotchas

Always verify Saito internals in the pinned source rather than guessing from older docs. These verified facts will save you hours:

1. **Do NOT use custom WebSocket paths on Saito's HTTP port (`12101`):**
   `saito/node/lib/saito/core/server.ts` explicitly calls `socket.destroy()` on any WebSocket `upgrade` request whose path is not `/wsopen`. Use **Server-Sent Events (`SSE`)** on Express instead — it works natively over HTTP/1.1, HTTP/2, HTTP/3, Caddy (`flush_interval -1`), and Nginx (`proxy_buffering off; X-Accel-Buffering: no`) without touching Saito core.
2. **Saito public keys are strictly 44 Base58 characters:**
   `saito-core` encodes 33-byte compressed `secp256k1` pubkeys in Base58 and **rejection-samples** during key generation until `pubkey.length === 44`. Your browser key generator *must* do the same, or `saito-core` will reject the key.
3. **Signatures hash canonical JSON with Blake3 (not SHA-256):**
   Saito signatures are 64-byte compact ECDSA (128 lowercase hex chars) over `blake3(utf8(canonicalJson(data)))`. Sort all object keys lexicographically and reject `undefined`, `NaN`, and `Infinity`. Note: in the browser, `@noble/secp256k1` v2 requires setting `secp.etc.hmacSha256Sync` before calling synchronous `.sign()`.
4. **Symlink `require()` resolution trap:**
   If you develop in `mod/yourmod/` and symlink it into `saito/node/mods/yourmod`, Node resolves relative `require('../../lib/...')` from the realpath (`mod/yourmod/`), breaking imports. Always wrap `ModTemplate` and shared deps (`blake3`, `secp256k1`, `base-58`) in a fallback resolver checking `process.cwd()` and `saito/node/node_modules`.
5. **Override `shouldAffixCallbackToModule` for NFT transfers:**
   `ModTemplate.onConfirmation(blk, tx, confnum)` only fires for transactions addressed to your module unless you override `shouldAffixCallbackToModule(modname, tx)` to also return `1` when `tx.type === 8` (`TransactionType::Bound`). Otherwise you will miss NFT transfers when users send their handle or club pass to another wallet!
6. **Know the 3-slip Bound-UTXO NFT anatomy (`nft.rs`):**
   Every Saito NFT is 3 consecutive slips inside a `Bound` transaction:
   - `slip1` (`Bound`): `amount` = quantity (`> 0`), `public_key` = immutable creator.
   - `slip2` (`Normal` or `ATR`): `amount` = SAITO deposit (nolans, governs ATR rebroadcast), `public_key` = **live current owner**.
   - `slip3` (`Bound`): `amount = 0`, `public_key` = 33-byte `nft_id` whose trailing 16 bytes (`17..33`) are the UTF-8 `nft_type` (e.g., `entmoot-handle`, `entmoot-list`).
7. **`CHECKOWNNFT` does NOT check `nftid`:**
   In Saito RustScript, `CHECKOWNNFT` alone ignores the specific NFT ID. To gate access on a specific NFT collection/pass, use **`CHECKOWNNFTWHERE`** (filtering `type` + `creator`) combined with **`CHECKFIELD`** on `__opcodes.checkownnftwhere.nft_id`.
8. **You don't need `Archive` or `Vault`:**
   `saito/node/lib/saito/storage.ts` guards Archive calls with `if (archive_mod)`, and both `app.wallet.createMintNFTTransaction` and `app.core.scripting` live directly in `saito-core`. Skip heavy optional modules unless you specifically need cross-app Vault UI integration.
9. **Watch out for silent local-only writes vs. Saito mainchain:**
   `wallet.createUnsignedTransactionWithDefaultFee` silently drops `default_fee` to `0` when a wallet has 0 SAITO. Keep **two** node configs: `options.local.conf` (`peers: []`, `disable_block_production: false`) for offline dev/E2E tests, and `options.mainnet.conf` (`peers: [{ host: "saito.io", port: 443, protocol: "https", synctype: "full" }]`, `disable_block_production: true`) for VPS deployments. Add a `MAINCHAIN_REQUIRED=1` guard that refuses writes with `503` if `peerCount === 0`, and upgrade optimistic local revisions with `confirmed_block` when `onConfirmation(blk, tx, 0)` fires.
10. **Safe online SQLite backups without `sqlite3` CLI:**
    Use Node's built-in `node:sqlite`: `db.prepare('VACUUM INTO ?').run(snapshotPath)` (bound parameter — never double-quoted strings, which SQLite parses as column names!).

---

## 4. Identity, Privacy & Permission Design

### Zero-Friction Cryptographic Identity
Never greet a new user with a wallet import or signup wall:
- Silently generate a valid 44-char Saito `secp256k1` keypair in IndexedDB on first visit.
- Let users participate immediately, with the VPS sponsoring Saito L1 fees behind self-hosted **ALTCHA SHA-256 Proof-of-Work** + per-pubkey rate limits.
- Make handles optional and **editable for free** via **Pattern 1 (Bound-UTXO Handle NFT)**: mint one `yourmod-handle` NFT once; thereafter, whoever owns `slip2` can broadcast free signed `profile_update` revisions to rename or update bio/avatar without re-minting.
- Offer **WebAuthn Passkey PRF** backup plus a passphrase-encrypted JSON keyfile fallback so users never lose their keys when switching phones.

### Always Decouple Read Access from Write Access
Don't bundle read and write permissions into rigid presets. Model them as **two independent axes** stored on-chain in your list/group manifest:
- **Read access:** Everyone · Pass NFT Holders · Invited Only (E2E encrypted)
- **Write access:** Only Me · Approved Editors (allowlist) · Anyone who can read

Compute and return `can_write: true | false` from the server using the *exact same authorization helper* that guards writes, so the frontend immediately hides write actions on read-only views. Also enforce that demoted or revoked members lose edit rights immediately — even on items they previously created on non-public lists.

### Never Trust `?viewer=` Query Parameters
If a list or item is read-gated (Private E2E or NFT-gated), **never** accept `?viewer=<pubkey>` in the URL — anyone can copy a pubkey and spoof it. Authenticate read requests with a silent `secp256k1` challenge-response endpoint returning a short-lived HMAC-signed `Bearer` token, cached automatically in the API client.

### Be Brutally Honest About Privacy Boundaries
Users shouldn't need a cryptography degree to know who can see their data:
- **True Zero-Knowledge Private:** Encrypt payloads and photos client-side with `AES-256-GCM` before upload. Wrap a **multi-epoch keyring** (`{ [epoch]: key }`) per member via `secp256k1` ECDH so revoking someone rotates to `epoch + 1` (blocking them from future items) while remaining members keep old epoch keys (so history stays readable). Never index plaintext coordinates or text server-side.
- **Pass-Gated (NFT Club):** Make it crystal clear in plain English that transferable NFT passes are enforced by the serving VPS, meaning the host server *can* read plaintext unless you choose E2E encryption.
- **Moderation:** You cannot delete L1 blocks, and you shouldn't pretend you can. Keep moderation strictly local (`mod_hidden` flag), authenticate `/admin` solely with signed admin pubkey challenges (+ optional localhost-only lock), and export a node-signed `/moderation-list` JSON so other nodes can opt into subscribing.

---

## 5. UI & Mobile-Web Philosophy

### Make It Zen — Never an Airplane Cockpit
Utility apps (especially map and field apps) should feel calm, airy, and readable outdoors on a phone screen:
- **Give 90%+ of the screen to the primary canvas.** Limit map chrome to one floating search pill at the top and one clean bottom dock.
- **Use crisp monochrome SVGs instead of emojis.** Emojis render inconsistently across iOS/Android/Linux and create visual noise.
- **Use progressive disclosure.** Show only the 3–4 essential fields upfront; tuck secondary attributes, revision histories, and key-recovery tools behind clean collapsible rows.
- **Design mobile-first, adapt to desktop:**
  - Use `100dvh` (not `100vh`) and `env(safe-area-inset-*)` padding for notched phones and home bars.
  - Keep all tap targets `>= 44px` and all `<input>` / `<select>` / `<textarea>` fonts `>= 16px` (prevents iOS Safari auto-zoom on focus).
  - Bottom sheets on mobile (`< 768px`) adapt naturally into airy floating side drawers on desktop (`>= 768px`).
- **Respect browser permission UX:**
  - Never prompt for Geolocation on page load — only on explicit user tap. Always provide a manual fallback (e.g., draggable center pin) if GPS is denied or weak under canopy, and cap `watchPosition` duration to protect battery.
  - Process photos client-side (HEIC decode, canvas resize/re-encode to WebP/JPEG, **fail-closed EXIF stripping** so personal metadata never leaks unless explicitly extracted for pin snapping).
  - Deploy behind **HTTPS** (Caddy's automatic Let's Encrypt TLS is effortless) — mobile browsers disable Geolocation and WebAuthn Passkeys on plain HTTP.

---

## 6. Engineering Discipline for Future Agents

1. **Read the pinned Saito source before writing code.** Don't assume API signatures — check `saito/node/lib/saito/` and `saito/rust/saito-core/` directly.
2. **Test every layer for real:**
   - Fast unit tests (`node --test`) for canonicalization, crypto, SQLite queries, ACL matrices, NFT parsing, and sync rejection of forged envelopes.
   - Live E2E test (`verify-e2e.cjs`) against an actual booting headless Saito node.
   - Smoke-test your own deployment & backup scripts (shell quoting and SQLite syntax bugs only show up when executed!).
   - Visually inspect live screenshots in a real browser at both **mobile (`390×844`)** and **desktop (`1280×800`)** — you *will* catch overlapping attributions and clipped placeholders that unit tests never see.
3. **Maintain a living `progress.md` and commit in small, cohesive milestones** with clear messages so the next session or contributor can pick up with zero context loss.
