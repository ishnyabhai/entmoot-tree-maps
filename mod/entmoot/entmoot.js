'use strict';

const path = require('node:path');

const ModTemplate = (() => {
  try {
    return require('../../lib/templates/modtemplate');
  } catch {
    return require(path.resolve(process.cwd(), 'lib/templates/modtemplate'));
  }
})();

const EntmootDatabase = require('./lib/database');
const PowGate = require('./lib/pow');
const { MediaStore } = require('./lib/media');
const SseHub = require('./lib/sse');
const { REQUEST_TYPES, canonicalJson, validateEnvelope } = require('./lib/schema');
const { verifyCanonical } = require('./lib/crypto');
const {
  NFT_TYPE_HANDLE,
  TRACKED_NFT_TYPES,
  TX_TYPE_BOUND,
  extractBoundNftTuples,
  verifyTrackedNftOwner
} = require('./lib/nft');
const { AdminController } = require('./lib/admin');
const ViewerAuth = require('./lib/viewer-auth');
const { mountEntmootRoutes } = require('./lib/api');

/**
 * Entmoot — Headless Saito module for decentralized tree mapping.
 *
 * Registered strictly in `core` (with `lite: []`). Exposes REST + SSE
 * endpoints for the standalone web client, wraps client-signed meta-TXs
 * into Saito L1 transactions, tracks Bound-UTXO NFTs (entmoot-handle,
 * entmoot-list), and indexes confirmed events in SQLite WAL (R*Tree + FTS5).
 */
class Entmoot extends ModTemplate {
  constructor(app) {
    super(app);

    this.name = 'Entmoot';
    this.slug = 'entmoot';
    this.description = 'Decentralized, permission-flexible tree mapping module';
    this.categories = 'Utilities Maps';

    // Never serve default Saito HTML/wallet shell from this module
    this.default_html = false;

    this.db = null;
    this.media = null;
    this.pow = null;
    this.sse = null;
    this.admin = null;
    this.viewerAuth = null;
  }

  /**
   * Listen to Entmoot messages AND Bound-UTXO NFT transactions so transfers or
   * ATR rebroadcasts of entmoot-handle / entmoot-list NFTs are always tracked.
   */
  shouldAffixCallbackToModule(modname, tx = null) {
    if (modname === this.name) {
      return 1;
    }
    if (tx && (tx.type === TX_TYPE_BOUND || tx.transaction_type === TX_TYPE_BOUND)) {
      return 1;
    }
    return 0;
  }

  async initialize(app) {
    await super.initialize(app);
    if (app.BROWSER) {
      return;
    }

    const dataDir = process.env.ENTMOOT_DATA_DIR
      ? path.resolve(process.env.ENTMOOT_DATA_DIR)
      : path.resolve(process.cwd(), 'data', 'entmoot');

    this.db = new EntmootDatabase(path.join(dataDir, 'entmoot.sq3'));
    this.media = new MediaStore(path.join(dataDir, 'media'));
    this.pow = new PowGate({
      hmacKey: process.env.ENTMOOT_POW_SECRET || undefined,
      defaultMaxNumber: Number(process.env.ENTMOOT_POW_DIFFICULTY || 50_000)
    });
    this.sse = new SseHub();

    const adminPubkeys = String(process.env.ENTMOOT_ADMIN_PUBKEYS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    this.admin = new AdminController({
      adminPubkeys,
      localhostOnly: process.env.ENTMOOT_ADMIN_LOCALHOST_ONLY === '1',
      sessionSecret: process.env.ENTMOOT_ADMIN_SECRET || undefined
    });
    this.viewerAuth = new ViewerAuth({
      sessionSecret: process.env.ENTMOOT_VIEWER_SECRET || undefined
    });

    console.info(
      `[Entmoot] Headless module initialized (dataDir=${dataDir}, admins=${adminPubkeys.length}, adminLocalhostOnly=${this.admin.localhostOnly})`
    );
  }

  async getConnectedPeerCount() {
    try {
      const peers = await this.app.network.getPeers();
      return Array.isArray(peers) ? peers.length : 0;
    } catch {
      return 0;
    }
  }

  async buildSignedSaitoTx(envelope) {
    const ownPubkey = await this.app.wallet.getPublicKey();
    const explicitFee = process.env.ENTMOOT_TX_FEE_NOLAN
      ? BigInt(process.env.ENTMOOT_TX_FEE_NOLAN)
      : undefined;
    const tx =
      explicitFee !== undefined
        ? await this.app.wallet.createUnsignedTransactionWithDefaultFee(
            ownPubkey,
            BigInt(0),
            explicitFee
          )
        : await this.app.wallet.createUnsignedTransactionWithDefaultFee(ownPubkey, BigInt(0));
    tx.msg = envelope;
    await tx.sign();
    return tx;
  }

  async propagateSaitoTx(tx) {
    await this.app.network.propagateTransaction(tx);
  }

  applyVerifiedEnvelope(envelope, txSig = null, confirmedBlock = null) {
    let result;
    switch (envelope.request) {
      case REQUEST_TYPES.TREE_UPSERT:
        result = this.db.applyTreeUpsert(envelope, txSig, confirmedBlock);
        if (result.ok && result.status !== 'duplicate') {
          this.sse.publish(
            'tree_upsert',
            {
              tree_id: envelope.data.tree_id,
              list_id: envelope.data.list_id,
              rev: envelope.data.rev,
              status: result.status,
              confirmed_block: confirmedBlock
            },
            envelope.data.list_id
          );
        }
        return result;

      case REQUEST_TYPES.TREE_DELETE:
        result = this.db.applyTreeDelete(envelope, txSig, confirmedBlock);
        if (result.ok && result.status !== 'duplicate') {
          this.sse.publish(
            'tree_delete',
            {
              tree_id: envelope.data.tree_id,
              list_id: envelope.data.list_id,
              rev: envelope.data.rev,
              confirmed_block: confirmedBlock
            },
            envelope.data.list_id
          );
        }
        return result;

      case REQUEST_TYPES.LIST_UPSERT:
        result = this.db.applyListUpsert(envelope);
        if (result.ok && result.status !== 'duplicate') {
          this.sse.publish(
            'list_upsert',
            { list_id: envelope.data.list_id, rev: envelope.data.rev },
            'all'
          );
        }
        return result;

      case REQUEST_TYPES.PROFILE_UPDATE: {
        const ownership = verifyTrackedNftOwner(
          this.db,
          envelope.data.nft_id,
          envelope.data.author_pubkey,
          NFT_TYPE_HANDLE
        );
        if (!ownership.ok) {
          return ownership;
        }
        result = this.db.applyProfileUpdate(envelope);
        if (result.ok && result.status !== 'duplicate') {
          this.sse.publish(
            'profile_update',
            { nft_id: envelope.data.nft_id, handle: result.handle },
            'all'
          );
        }
        return result;
      }

      default:
        return { ok: false, error: `unsupported request: ${envelope.request}` };
    }
  }

  async onConfirmation(blk, tx, confnum) {
    if (this.app.BROWSER || Number(confnum) !== 0 || !this.db) {
      return;
    }

    // 1. Track live Bound-UTXO NFT mints, transfers, and ATR rebroadcasts
    const boundTuples = extractBoundNftTuples(tx);
    for (const tuple of boundTuples) {
      if (TRACKED_NFT_TYPES.has(tuple.nft_type)) {
        this.db.upsertNftTracking(tuple, tx.signature || null);
        console.info(
          `[Entmoot] Tracked Bound NFT type=${tuple.nft_type} id=${tuple.nft_id.slice(0, 12)}... owner=${tuple.owner_pubkey.slice(0, 8)}...`
        );
      }
    }

    // 2. Process Entmoot application messages
    const txmsg = tx.returnMessage();
    if (!txmsg || txmsg.module !== this.name) {
      return;
    }

    // 2a. On-chain Club pass seat grants signed by list owner
    if (txmsg.request === 'list_pass_grant' && txmsg.data && typeof txmsg.sig === 'string') {
      const g = txmsg.data;
      const list = this.db.getListById(String(g.list_id || ''));
      if (
        list &&
        list.visibility === 'nft_gated' &&
        list.nft_gate?.nft_id &&
        list.owner_pubkey === g.owner_pubkey &&
        verifyCanonical(canonicalJson(g), txmsg.sig, g.owner_pubkey)
      ) {
        this.db.upsertNftTracking(
          {
            nft_id: list.nft_gate.nft_id,
            nft_type: list.nft_gate.type || 'entmoot-list',
            creator_pubkey: list.nft_gate.creator,
            owner_pubkey: g.recipient_pubkey,
            quantity: String(Math.max(Number(g.quantity) || 1, 1)),
            deposit_nolan: '0'
          },
          tx.signature || null
        );
      }
      return;
    }

    const validated = validateEnvelope(txmsg);
    if (!validated.ok) {
      if (txmsg.request !== 'username_nft_mint') {
        console.warn(`[Entmoot] Ignoring invalid on-chain tx: ${validated.error}`);
      }
      return;
    }

    if (!verifyCanonical(validated.canonicalString, txmsg.sig, validated.signerPubkey)) {
      console.warn('[Entmoot] Ignoring on-chain tx with invalid author signature');
      return;
    }

    const blockId = blk?.id != null ? Number(blk.id) : null;
    const applied = this.applyVerifiedEnvelope(txmsg, tx.signature || null, blockId);
    if (!applied.ok) {
      console.warn(`[Entmoot] Rejected confirmed tx (${validated.request}): ${applied.error}`);
    } else if (applied.status !== 'duplicate') {
      console.info(
        `[Entmoot] Indexed confirmed ${validated.request} (block=${blockId ?? '?'}, status=${applied.status})`
      );
    } else if (blockId != null) {
      console.info(
        `[Entmoot] Confirmed ${validated.request} on Saito mainchain block #${blockId}`
      );
    }
  }

  webServer(app, expressapp, express) {
    if (app.BROWSER) {
      return;
    }
    mountEntmootRoutes(this, expressapp, express);
  }
}

module.exports = Entmoot;
