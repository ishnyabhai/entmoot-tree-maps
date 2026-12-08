#!/usr/bin/env node
'use strict';

/**
 * Trustless peer VPS swarm catch-up CLI for Entmoot.
 *
 * Hydrates a fresh VPS's local SQLite index + content-addressed photo store from any
 * existing Entmoot node's `GET /api/entmoot/sync` endpoint. Every single list, profile,
 * and tree envelope is structurally validated AND cryptographically verified against its
 * author's secp256k1 signature over blake3(canonicalJson(data)) — zero trust in the peer.
 *
 * Usage:
 *   node scripts/sync-peer.cjs --peer https://trees.example.org \
 *     --db ./data/entmoot/entmoot.sqlite \
 *     --media-dir ./data/entmoot/media
 */

const path = require('node:path');
const EntmootDatabase = require('../mod/entmoot/lib/database');
const { MediaStore } = require('../mod/entmoot/lib/media');
const { validateEnvelope, REQUEST_TYPES } = require('../mod/entmoot/lib/schema');
const { verifyCanonical, sha256Hex } = require('../mod/entmoot/lib/crypto');

function verifySignedEnvelope(envelope) {
  const check = validateEnvelope(envelope);
  if (!check.ok) {
    return { ok: false, error: `schema invalid: ${check.error}` };
  }
  const signer =
    envelope.request === REQUEST_TYPES.LIST_UPSERT
      ? envelope.data.owner_pubkey
      : envelope.data.author_pubkey;
  if (!verifyCanonical(check.canonicalString, envelope.sig, signer)) {
    return { ok: false, error: 'secp256k1 signature verification failed' };
  }
  return { ok: true };
}

async function mirrorPhotoBlob({ baseUrl, sha256, encrypted, mediaStore, fetchImpl }) {
  if (!mediaStore || !sha256 || !/^[0-9a-f]{64}$/.test(sha256)) return 'skipped';
  if (encrypted) {
    if (mediaStore.locateEncrypted(sha256)) return 'cached';
    const res = await fetchImpl(`${baseUrl}/api/entmoot/media/encrypted/${sha256}`);
    if (!res.ok) return 'missing';
    const buf = Buffer.from(await res.arrayBuffer());
    if (sha256Hex(buf) !== sha256) return 'hash_mismatch';
    const saved = mediaStore.putEncrypted(buf, sha256);
    return saved.ok ? 'downloaded' : 'rejected';
  }
  if (mediaStore.locate(sha256)) return 'cached';
  const res = await fetchImpl(`${baseUrl}/api/entmoot/media/${sha256}`);
  if (!res.ok) return 'missing';
  const buf = Buffer.from(await res.arrayBuffer());
  if (sha256Hex(buf) !== sha256) return 'hash_mismatch';
  const saved = mediaStore.put(buf, sha256);
  return saved.ok ? 'downloaded' : 'rejected';
}

async function syncFromPeer({
  peerUrl,
  db,
  mediaStore = null,
  skipMedia = false,
  limit = 500,
  fetchImpl = globalThis.fetch
}) {
  const baseUrl = String(peerUrl || '').replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error('peerUrl is required');
  }

  const stats = {
    batches: 0,
    listsApplied: 0,
    profilesApplied: 0,
    nftsApplied: 0,
    revisionsApplied: 0,
    rejected: 0,
    mediaDownloaded: 0,
    mediaMissing: 0
  };

  let since = 0;
  let guard = 0;
  const seenPhotoHashes = new Set();

  while (guard < 10_000) {
    guard += 1;
    const url = `${baseUrl}/api/entmoot/sync?since=${since}&limit=${limit}`;
    const res = await fetchImpl(url);
    if (!res.ok) {
      throw new Error(`Peer sync request failed (${res.status}) at ${url}`);
    }
    const batch = await res.json();
    if (!batch || !batch.ok) {
      throw new Error(batch?.error || 'Peer returned invalid sync payload');
    }
    stats.batches += 1;

    // 1. Tracked NFTs (needed before Club pass-gated / profile writes)
    for (const nft of batch.tracked_nfts || []) {
      db.upsertNftTracking(nft, nft.last_tx_sig || null);
      stats.nftsApplied += 1;
    }

    // 2. Cryptographically verified list manifests
    for (const item of batch.list_envelopes || []) {
      const env = item?.envelope;
      const verified = verifySignedEnvelope(env);
      if (!verified.ok) {
        stats.rejected += 1;
        continue;
      }
      const applied = db.applyListUpsert(env, { allowSnapshot: true });
      if (applied.ok) stats.listsApplied += 1;
      else stats.rejected += 1;
    }

    // 3. Cryptographically verified username profiles
    for (const item of batch.profile_envelopes || []) {
      const env = item?.envelope;
      const verified = verifySignedEnvelope(env);
      if (!verified.ok) {
        stats.rejected += 1;
        continue;
      }
      const applied = db.applyProfileUpdate(env, { allowSnapshot: true });
      if (applied.ok) stats.profilesApplied += 1;
      else stats.rejected += 1;
    }

    // 4. Cryptographically verified tree revisions in chronological order
    const revisions = batch.tree_revisions || [];
    for (const item of revisions) {
      const env = item?.envelope;
      const verified = verifySignedEnvelope(env);
      if (!verified.ok) {
        stats.rejected += 1;
        continue;
      }
      const applied =
        env.request === REQUEST_TYPES.TREE_DELETE
          ? db.applyTreeDelete(env, item.tx_sig || null)
          : db.applyTreeUpsert(env, item.tx_sig || null);

      if (applied.ok) {
        stats.revisionsApplied += 1;
        if (
          !skipMedia &&
          mediaStore &&
          env.request === REQUEST_TYPES.TREE_UPSERT &&
          env.data.visibility !== 'private_e2e' &&
          Array.isArray(env.data.payload?.photos)
        ) {
          for (const photo of env.data.payload.photos) {
            for (const hash of [photo.sha256, photo.thumb_sha256]) {
              if (!hash || seenPhotoHashes.has(hash)) continue;
              seenPhotoHashes.add(hash);
              const mStatus = await mirrorPhotoBlob({
                baseUrl,
                sha256: hash,
                encrypted: false,
                mediaStore,
                fetchImpl
              });
              if (mStatus === 'downloaded') stats.mediaDownloaded += 1;
              else if (mStatus === 'missing') stats.mediaMissing += 1;
            }
          }
        }
      } else {
        stats.rejected += 1;
      }
    }

    const nextCursor = Number(batch.cursor) || since;
    if (revisions.length < limit || nextCursor <= since) {
      break;
    }
    since = nextCursor;
  }

  return stats;
}

function parseArgs(argv) {
  const out = {
    peer: process.env.ENTMOOT_SYNC_PEER || '',
    dbPath: path.resolve(process.cwd(), 'data/entmoot/entmoot.sqlite'),
    mediaDir: path.resolve(process.cwd(), 'data/entmoot/media'),
    skipMedia: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--peer' && argv[i + 1]) out.peer = argv[++i];
    else if (arg === '--db' && argv[i + 1]) out.dbPath = path.resolve(argv[++i]);
    else if (arg === '--media-dir' && argv[i + 1]) out.mediaDir = path.resolve(argv[++i]);
    else if (arg === '--skip-media') out.skipMedia = true;
  }
  return out;
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.peer) {
    console.error(
      'Usage: node scripts/sync-peer.cjs --peer https://existing-node.org [--db path] [--media-dir path] [--skip-media]'
    );
    process.exit(1);
  }
  const db = new EntmootDatabase(args.dbPath);
  const mediaStore = args.skipMedia ? null : new MediaStore(args.mediaDir);
  syncFromPeer({ peerUrl: args.peer, db, mediaStore, skipMedia: args.skipMedia })
    .then((stats) => {
      db.close();
      console.log('[Entmoot] Swarm sync complete:', JSON.stringify(stats, null, 2));
    })
    .catch((err) => {
      db.close();
      console.error('[Entmoot] Swarm sync failed:', err.message);
      process.exit(1);
    });
}

module.exports = { syncFromPeer, verifySignedEnvelope };
