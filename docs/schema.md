# Entmoot On-Chain Transaction Schema (v1)

This specification defines every message that Entmoot broadcasts onto Saito Layer-1. All payloads are compact (~600–1,400 bytes), deterministic, and verifiable by any independent node running the `entmoot` module without trusting the originating VPS.

## 1. Canonical Envelope & Signing Rules

Every Entmoot transaction uses Saito's standard `tx.msg` envelope:

```json
{
  "module": "Entmoot",
  "request": "tree_upsert | tree_delete | list_upsert | profile_update",
  "data": { "...": "..." },
  "opt": { "client": "web-v1" },
  "sig": "<128-char lowercase hex compact secp256k1 ECDSA signature>",
  "access_hash": "<64-char hex Blake3 RustScript hash or null>",
  "access_script": null,
  "access_witness": null
}
```

### Cryptographic Alignment With `saito-core`
- **Public keys (`*_pubkey`):** 33-byte compressed `secp256k1` public keys encoded in Base58, **strictly 44 characters** (matching `saito-core/src/core/util/crypto.rs::generate_keys`).
- **Canonical serialization (`canonicalJson(data)`):** UTF-8 JSON with object keys sorted lexicographically (UTF-16 code unit order), arrays preserved in order, no whitespace, no `NaN`/`Infinity`/`undefined`.
- **Signature (`sig`):** `secp256k1` compact 64-byte ECDSA over `blake3(utf8(canonicalJson(data)))`, encoded as 128 lowercase hex characters. This matches `app.crypto.signMessage` / `app.crypto.verifyMessage` in `saito-core` byte-for-byte.
- **Photo digests (`sha256`, `thumb_sha256`):** 64-char lowercase hex SHA-256 over the compressed binary photo bytes (post-HEIC-decode, post-rotation, post-EXIF-strip).
- **Timestamps (`ts`):** Unix epoch **milliseconds** (integer), matching `Date.now()` and Saito `Timestamp`.
- **NFT IDs (`nft_id`):** 66-char lowercase hex matching `slip3.public_key` in `saito-core/src/core/consensus/nft.rs`, with trailing 16-byte UTF-8 `nft_type`:
  - `entmoot-handle` — Editable Username NFT (quantity `1`)
  - `entmoot-list` — Transferable Guild / Club Split NFT (quantity `>= 1`)

### Hard Size & Field Limits (DoS / Sanity Guardrails)
- Max serialized `data` size: **16 KiB** (`tree_upsert`, `list_upsert`), **2 KiB** (`tree_delete`, `profile_update`)
- Max `photos` per tree: **8**
- Max `tags` per tree: **16** (each `1–32` chars, lowercase `[a-z0-9-]`)
- Max `name` / `species_*`: **120** chars; max `description`: **2,000** chars
- Latitude: `[-90, 90]`, Longitude: `[-180, 180]` (finite numbers)
- Revision numbers: positive integers starting at `1`; `rev === 1` MUST have `prev_sig: null`, and `rev > 1` MUST have `prev_sig` equal to the previous accepted tip's `sig`.

---

## 2. `tree_upsert` (Create or Edit a Tree)

### Plaintext Variant (`visibility`: `"public"` | `"curated"` | `"nft_gated"`)

```json
{
  "module": "Entmoot",
  "request": "tree_upsert",
  "data": {
    "v": 1,
    "tree_id": "0194f1c2-7e90-7b2a-9a11-4f8b2d0c8e31",
    "rev": 1,
    "prev_sig": null,
    "list_id": "public",
    "author_pubkey": "<44-char base58 saito pubkey>",
    "ts": 1765148400000,
    "visibility": "public",
    "payload": {
      "lat": 37.76942,
      "lng": -122.48621,
      "gps_accuracy_m": 4.5,
      "name": "West Trailhead Grandmother Oak",
      "species_common": "Coast Live Oak",
      "species_scientific": "Quercus agrifolia",
      "description": "Mature specimen beside the west trailhead.",
      "attrs": {
        "dbh_cm": 145,
        "health": "good",
        "fruiting": false
      },
      "photos": [
        {
          "sha256": "<64-hex>",
          "thumb_sha256": "<64-hex>",
          "w": 1280,
          "h": 960,
          "mime": "image/webp"
        }
      ],
      "tags": ["heritage", "shade"]
    }
  },
  "opt": { "client": "web-v1" },
  "sig": "<128-hex>",
  "access_hash": null
}
```

### Private E2E Variant (`visibility`: `"private_e2e"`)
For Tier 2 private lists, the entire `payload` (including coordinates, name, species, notes, and photo hashes) is encrypted client-side with the list's symmetric key `K_list`:

```json
"payload": {
  "alg": "AES-256-GCM",
  "key_epoch": 1,
  "iv": "<base64 12-byte nonce>",
  "ciphertext": "<base64 ciphertext + auth tag>"
}
```

When decrypted in the browser, `ciphertext` parses to the exact same JSON structure as the plaintext `payload` above. The server stores `lat = NULL, lng = NULL` and never inserts Tier 2 rows into `trees_rtree` or `trees_fts`.

---

## 3. `tree_delete` (Append-Only Tombstone)

```json
{
  "module": "Entmoot",
  "request": "tree_delete",
  "data": {
    "v": 1,
    "tree_id": "0194f1c2-7e90-7b2a-9a11-4f8b2d0c8e31",
    "rev": 2,
    "prev_sig": "<128-hex sig of rev 1>",
    "list_id": "public",
    "author_pubkey": "<44-char base58 saito pubkey>",
    "ts": 1765149000000,
    "reason": "duplicate"
  },
  "opt": { "client": "web-v1" },
  "sig": "<128-hex>",
  "access_hash": null
}
```

Authorization: accepted iff `rev === current_rev + 1`, `prev_sig === tip_sig`, and `author_pubkey` is the tree's `original_author` (or an authorized list editor/owner on Tier 4 curated lists).

---

## 4. `list_upsert` (Permissioned List Manifest)

Defines a list across Tiers 2, 3, or 4 (the `"public"` list is implicit and always exists).

```json
{
  "module": "Entmoot",
  "request": "list_upsert",
  "data": {
    "v": 1,
    "list_id": "0194f1c2-9910-7c11-88aa-1234567890ab",
    "rev": 1,
    "prev_sig": null,
    "owner_pubkey": "<44-char base58 saito pubkey>",
    "ts": 1765148400000,
    "visibility": "private_e2e | nft_gated | curated",
    "name": "Marin Foraging Groves",
    "description": "Private seasonal fruit & nut map.",
    "write_policy": {
      "mode": "owner_only | allowlist | nft_holders",
      "writers": ["<44-char base58 pubkey>"]
    },
    "nft_gate": null,
    "key_epoch": 1,
    "members": [
      {
        "pubkey": "<44-char base58 pubkey>",
        "role": "owner | editor | reader",
        "wrapped_key": "<base64 AES-GCM(ECDH_shared_secret, K_list)>",
        "iv": "<base64 12-byte nonce>"
      }
    ]
  },
  "opt": { "client": "web-v1" },
  "sig": "<128-hex>",
  "access_hash": "<64-hex RustScript hash if nft_gated, else null>"
}
```

For Tier 3 (`visibility: "nft_gated"`), `nft_gate` specifies `{ "type": "entmoot-list", "creator": "<pubkey>", "nft_id": "<optional 66-hex>" }` and `access_hash` commits to the corresponding `CHECKOWNNFTWHERE` RustScript.

---

## 5. `profile_update` (Editable Username NFT Revision — Pattern 1)

Anchors a human-readable handle to an on-chain `entmoot-handle` Bound-UTXO NFT while allowing zero-fee edits signed by the current `slip2` owner:

```json
{
  "module": "Entmoot",
  "request": "profile_update",
  "data": {
    "v": 1,
    "nft_id": "<66-char lowercase hex slip3 pubkey>",
    "rev": 1,
    "prev_sig": null,
    "author_pubkey": "<44-char base58 current slip2 owner>",
    "ts": 1765148400000,
    "handle": "treebeard",
    "display_name": "Treebeard",
    "bio": "Mapping old-growth oaks.",
    "avatar_sha256": null
  },
  "opt": { "client": "web-v1" },
  "sig": "<128-hex>",
  "access_hash": null
}
```

Indexers enforce:
1. `handle` matches `/^[a-z0-9][a-z0-9_-]{1,28}[a-z0-9]$/` (case-folded to lowercase).
2. Deterministic **first-confirmed-wins** uniqueness across all active `nft_id`s.
3. `author_pubkey` is verified against the live `slip2` owner of `nft_id` in `saito-core`'s UTXO set.
