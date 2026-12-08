'use strict';

const path = require('node:path');
const { blake3Digest } = require('./crypto');

function resolveBase58() {
  try {
    return require('base-58');
  } catch {
    const candidates = [
      path.resolve(process.cwd(), 'node_modules', 'base-58'),
      path.resolve(__dirname, '../../../saito/node/node_modules', 'base-58')
    ];
    for (const c of candidates) {
      try {
        return require(c);
      } catch {
        // continue
      }
    }
    throw new Error('Could not resolve base-58');
  }
}

const Base58 = resolveBase58();

const NFT_TYPE_HANDLE = 'entmoot-handle';
const NFT_TYPE_LIST = 'entmoot-list';
const TRACKED_NFT_TYPES = new Set([NFT_TYPE_HANDLE, NFT_TYPE_LIST]);

// Matches saito-core/src/core/consensus/slip.rs & transaction.rs enum discriminants
const SLIP_TYPE_NORMAL = 0;
const SLIP_TYPE_ATR = 1;
const SLIP_TYPE_BOUND = 8;
const TX_TYPE_BOUND = 8;

/**
 * Decode a 33-byte (66-hex) slip3 NFT id's trailing 16-byte UTF-8 nft_type.
 * Matches Wallet::extractNFTType & nft.rs::get_type.
 */
function extractNftType(nftIdHex = '') {
  if (typeof nftIdHex !== 'string' || nftIdHex.length < 66 || !/^[0-9a-fA-F]+$/.test(nftIdHex)) {
    return '';
  }
  const bytes = Buffer.from(nftIdHex.slice(0, 66), 'hex');
  if (bytes.length !== 33) return '';
  let end = 33;
  while (end > 17 && bytes[end - 1] === 0) {
    end--;
  }
  return bytes.subarray(17, end).toString('utf8');
}

function slipPubkeyToHex(pk) {
  if (!pk) return null;
  if (Buffer.isBuffer(pk) || pk instanceof Uint8Array) {
    return Buffer.from(pk).toString('hex').toLowerCase();
  }
  if (typeof pk === 'string') {
    if (/^[0-9a-fA-F]{66}$/.test(pk)) {
      return pk.toLowerCase();
    }
    try {
      const decoded = Buffer.from(Base58.decode(pk));
      if (decoded.length === 33) {
        return decoded.toString('hex').toLowerCase();
      }
    } catch {
      return null;
    }
  }
  return null;
}

function slipPubkeyToBase58(pk) {
  if (!pk) return null;
  if (typeof pk === 'string' && pk.length === 44 && !/^[0-9a-fA-F]{66}$/.test(pk)) {
    return pk;
  }
  const hex = slipPubkeyToHex(pk);
  if (!hex || hex.length !== 66) return null;
  return Base58.encode(Buffer.from(hex, 'hex'));
}

function normalizeSlipType(slip) {
  const t = slip?.type ?? slip?.slip_type;
  if (typeof t === 'number') return t;
  const s = String(t || '').toLowerCase();
  if (s === 'bound') return SLIP_TYPE_BOUND;
  if (s === 'normal') return SLIP_TYPE_NORMAL;
  if (s === 'atr') return SLIP_TYPE_ATR;
  return -1;
}

function normalizeAmount(slip) {
  try {
    return BigInt(slip?.amount ?? 0);
  } catch {
    return 0n;
  }
}

/**
 * Extract all valid 3-slip Bound-UTXO NFT tuples from a Transaction's output slips.
 * Mirrors saito-core/src/core/consensus/nft.rs::from_slips & collect_tuples.
 */
function extractBoundNftTuples(tx) {
  if (!tx) return [];
  const txType = tx.type ?? tx.transaction_type;
  const isBoundTx =
    txType === TX_TYPE_BOUND ||
    String(txType || '').toLowerCase() === 'bound';
  if (!isBoundTx) return [];

  const slips = Array.isArray(tx.to) ? tx.to : [];
  const tuples = [];

  for (let i = 0; i + 2 < slips.length; ) {
    const s1 = slips[i];
    const s2 = slips[i + 1];
    const s3 = slips[i + 2];

    const t1 = normalizeSlipType(s1);
    const t2 = normalizeSlipType(s2);
    const t3 = normalizeSlipType(s3);
    const a1 = normalizeAmount(s1);
    const a2 = normalizeAmount(s2);
    const a3 = normalizeAmount(s3);

    const validTriple =
      t1 === SLIP_TYPE_BOUND &&
      (t2 === SLIP_TYPE_NORMAL || t2 === SLIP_TYPE_ATR) &&
      t3 === SLIP_TYPE_BOUND &&
      a1 > 0n &&
      a3 === 0n;

    if (validTriple) {
      const nftId = slipPubkeyToHex(s3.publicKey ?? s3.public_key);
      const creator = slipPubkeyToBase58(s1.publicKey ?? s1.public_key);
      const owner = slipPubkeyToBase58(s2.publicKey ?? s2.public_key);
      if (nftId && nftId.length === 66 && creator && owner) {
        tuples.push({
          nft_id: nftId,
          nft_type: extractNftType(nftId),
          creator_pubkey: creator,
          owner_pubkey: owner,
          quantity: a1.toString(),
          deposit_nolan: a2.toString(),
          utxokey1: s1.utxo_key || s1.utxoKey || null,
          utxokey2: s2.utxo_key || s2.utxoKey || null,
          utxokey3: s3.utxo_key || s3.utxoKey || null
        });
      }
      i += 3;
    } else {
      i += 1;
    }
  }

  return tuples;
}

/**
 * Deterministic 66-hex fallback NFT ID for unfunded local-dev nodes when no
 * sponsor UTXO is available yet. Uses the exact same 17-byte prefix + 16-byte
 * trailing UTF-8 nft_type layout as saito-core::Wallet::create_nft_uuid.
 */
function buildFallbackNftId(recipientPubkey, nftType, nonce = Date.now()) {
  const prefix = blake3Digest(`entmoot-nft-fallback|${nftType}|${recipientPubkey}|${nonce}`).subarray(0, 17);
  const typeBuf = Buffer.alloc(16, 0);
  Buffer.from(nftType, 'utf8').copy(typeBuf, 0, 0, 16);
  return Buffer.concat([prefix, typeBuf]).toString('hex');
}

/**
 * Attempt a real server-sponsored Bound-UTXO NFT mint via app.wallet.createMintNFTTransaction.
 * Falls back cleanly to a signed off-chain/transient claim if the sponsor wallet has 0 SAITO
 * (e.g. fresh local dev node).
 */
async function mintUsernameNft(app, { recipientPubkey, handle, depositNolan = 10_000n, feeNolan = 0n }) {
  const sponsorPubkey = await app.wallet.getPublicKey();
  const balance = BigInt((await app.wallet.getBalance()) || 0);
  const txmsg = {
    module: 'Entmoot',
    request: 'username_nft_mint',
    data: {
      v: 1,
      handle,
      recipient_pubkey: recipientPubkey,
      ts: Date.now()
    }
  };

  if (balance > depositNolan + feeNolan && typeof app.wallet.createMintNFTTransaction === 'function') {
    try {
      const tx = await app.wallet.createMintNFTTransaction(
        BigInt(1),
        depositNolan,
        txmsg,
        feeNolan,
        recipientPubkey,
        NFT_TYPE_HANDLE
      );
      await tx.sign();
      const nftId = String(app.wallet.computeNFTIdFromTx(tx) || '').toLowerCase();
      await app.network.propagateTransaction(tx);
      if (nftId.length === 66) {
        return {
          ok: true,
          utxoBacked: true,
          nft_id: nftId,
          tx_sig: tx.signature || null,
          tuple: {
            nft_id: nftId,
            nft_type: NFT_TYPE_HANDLE,
            creator_pubkey: sponsorPubkey,
            owner_pubkey: recipientPubkey,
            quantity: '1',
            deposit_nolan: depositNolan.toString(),
            utxokey1: tx.to?.[0]?.utxo_key || null,
            utxokey2: tx.to?.[1]?.utxo_key || null,
            utxokey3: tx.to?.[2]?.utxo_key || null
          }
        };
      }
    } catch (err) {
      console.warn('[Entmoot] Sponsored Bound-UTXO mint unavailable, using fallback:', err.message);
    }
  }

  // Fallback when node has 0 SAITO balance (dev/unfunded sponsor wallet)
  const nftId = buildFallbackNftId(recipientPubkey, NFT_TYPE_HANDLE);
  return {
    ok: true,
    utxoBacked: false,
    nft_id: nftId,
    tx_sig: null,
    tuple: {
      nft_id: nftId,
      nft_type: NFT_TYPE_HANDLE,
      creator_pubkey: sponsorPubkey,
      owner_pubkey: recipientPubkey,
      quantity: '1',
      deposit_nolan: '0',
      utxokey1: null,
      utxokey2: null,
      utxokey3: null
    }
  };
}

const { canonicalJson } = require('./schema');

/**
 * Build a Saito RustScript JSON AST locking a Tier 3 Club / Pass-Gated list
 * to holders of an `entmoot-list` Bound-UTXO / Split NFT.
 *
 * Uses CHECKOWNNFTWHERE (filtering type & creator) and, when pinning one exact
 * nft_id, pairs it with CHECKFIELD on __opcodes.checkownnftwhere.nft_id
 * (per SAITO-APPLICATIONS-PAY-TO-SCRIPT-HASH.md).
 */
function buildListAccessScript({ creator, nftId = null, nftType = NFT_TYPE_LIST }) {
  const checkOwnLeaf = {
    op: 'CHECKOWNNFTWHERE',
    where: [
      { field: 'type', operator: '==', value: nftType },
      { field: 'creator', operator: '==', value: creator }
    ]
  };

  if (!nftId) {
    return checkOwnLeaf;
  }

  return {
    op: 'AND',
    args: [
      checkOwnLeaf,
      {
        op: 'CHECKFIELD',
        field: '__opcodes.checkownnftwhere.nft_id',
        operator: '==',
        value: String(nftId).toLowerCase()
      }
    ]
  };
}

function stripWitnessKeys(node) {
  if (Array.isArray(node)) return node.map(stripWitnessKeys);
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === 'witness') continue;
      out[k] = stripWitnessKeys(v);
    }
    return out;
  }
  return node;
}

/**
 * Compute Saito's canonical Blake3 script hash (matching Script::hash / app.core.scripting.hash).
 */
function computeScriptHash(app, script) {
  if (app?.core?.scripting && typeof app.core.scripting.hash === 'function') {
    try {
      return app.core.scripting.hash(script);
    } catch {
      // fall back to JS canonical Blake3
    }
  }
  return blake3Digest(canonicalJson(stripWitnessKeys(script))).toString('hex');
}

/**
 * Mint a transferable Bound-UTXO Split NFT (`entmoot-list`) for a Tier 3 Club list.
 * Supports multiple transferable seats (`quantity >= 1`), with automatic dev fallback
 * when the local node holds 0 SAITO.
 */
async function mintListPassNft(
  app,
  { recipientPubkey, listId, name, quantity = 10, depositNolan = 10_000n, feeNolan = 0n }
) {
  const sponsorPubkey = await app.wallet.getPublicKey();
  const balance = BigInt((await app.wallet.getBalance()) || 0);
  const safeQty = BigInt(Math.min(Math.max(Number(quantity) || 1, 1), 10_000));
  const txmsg = {
    module: 'Entmoot',
    request: 'list_pass_mint',
    data: {
      v: 1,
      list_id: listId,
      name,
      quantity: Number(safeQty),
      recipient_pubkey: recipientPubkey,
      ts: Date.now()
    }
  };

  if (balance > depositNolan + feeNolan && typeof app.wallet.createMintNFTTransaction === 'function') {
    try {
      const tx = await app.wallet.createMintNFTTransaction(
        safeQty,
        depositNolan,
        txmsg,
        feeNolan,
        recipientPubkey,
        NFT_TYPE_LIST
      );
      await tx.sign();
      const nftId = String(app.wallet.computeNFTIdFromTx(tx) || '').toLowerCase();
      await app.network.propagateTransaction(tx);
      if (nftId.length === 66) {
        const script = buildListAccessScript({ creator: sponsorPubkey, nftId });
        return {
          ok: true,
          utxoBacked: true,
          nft_id: nftId,
          creator: sponsorPubkey,
          access_script: script,
          access_hash: computeScriptHash(app, script),
          tx_sig: tx.signature || null,
          tuple: {
            nft_id: nftId,
            nft_type: NFT_TYPE_LIST,
            creator_pubkey: sponsorPubkey,
            owner_pubkey: recipientPubkey,
            quantity: safeQty.toString(),
            deposit_nolan: depositNolan.toString(),
            utxokey1: tx.to?.[0]?.utxo_key || null,
            utxokey2: tx.to?.[1]?.utxo_key || null,
            utxokey3: tx.to?.[2]?.utxo_key || null
          }
        };
      }
    } catch (err) {
      console.warn('[Entmoot] Sponsored list-pass NFT mint unavailable, using fallback:', err.message);
    }
  }

  const nftId = buildFallbackNftId(recipientPubkey, NFT_TYPE_LIST);
  const script = buildListAccessScript({ creator: sponsorPubkey, nftId });
  return {
    ok: true,
    utxoBacked: false,
    nft_id: nftId,
    creator: sponsorPubkey,
    access_script: script,
    access_hash: computeScriptHash(app, script),
    tx_sig: null,
    tuple: {
      nft_id: nftId,
      nft_type: NFT_TYPE_LIST,
      creator_pubkey: sponsorPubkey,
      owner_pubkey: recipientPubkey,
      quantity: safeQty.toString(),
      deposit_nolan: '0',
      utxokey1: null,
      utxokey2: null,
      utxokey3: null
    }
  };
}

/**
 * Verify that `pubkey` currently owns `nftId` (slip2 owner in live nft_tracking).
 */
function verifyTrackedNftOwner(db, nftId, pubkey, expectedType = NFT_TYPE_HANDLE) {
  const row = db.getNftTracking(nftId);
  if (!row) {
    return { ok: false, error: 'unknown nft_id (not tracked on this node)' };
  }
  if (expectedType && row.nft_type !== expectedType) {
    return { ok: false, error: `nft_id type mismatch (expected ${expectedType})` };
  }
  if (row.owner_pubkey !== pubkey) {
    return { ok: false, error: 'signer does not currently own this NFT (slip2 owner mismatch)' };
  }
  return { ok: true, nft: row };
}

/**
 * Check whether `pubkey` satisfies a Tier 3 `nft_gated` list's pass requirement.
 * List owners always have access; otherwise the viewer must hold a matching
 * tracked `entmoot-list` NFT (matching creator and optional pinned nft_id).
 */
function hasListPassAccess(db, list, pubkey) {
  if (!list || list.visibility !== 'nft_gated') return true;
  if (!pubkey) return false;
  if (list.owner_pubkey === pubkey) return true;
  const gate = list.nft_gate;
  if (!gate) return false;
  return db.doesPubkeyHoldMatchingNft({
    ownerPubkey: pubkey,
    nftType: gate.type || NFT_TYPE_LIST,
    creatorPubkey: gate.creator || null,
    nftId: gate.nft_id || null
  });
}

module.exports = {
  NFT_TYPE_HANDLE,
  NFT_TYPE_LIST,
  TRACKED_NFT_TYPES,
  SLIP_TYPE_NORMAL,
  SLIP_TYPE_ATR,
  SLIP_TYPE_BOUND,
  TX_TYPE_BOUND,
  extractNftType,
  extractBoundNftTuples,
  buildFallbackNftId,
  buildListAccessScript,
  computeScriptHash,
  mintUsernameNft,
  mintListPassNft,
  verifyTrackedNftOwner,
  hasListPassAccess
};
