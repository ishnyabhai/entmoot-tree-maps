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
const { REQUEST_TYPES, validateEnvelope } = require('./lib/schema');
const { verifyCanonical } = require('./lib/crypto');
const { mountEntmootRoutes } = require('./lib/api');

/**
 * Entmoot — Headless Saito module for decentralized tree mapping.
 *
 * Registered strictly in `core` (with `lite: []`). Exposes REST + SSE
 * endpoints for the standalone web client, wraps client-signed meta-TXs
 * into Saito L1 transactions, and indexes confirmed events in SQLite WAL
 * with R*Tree spatial and FTS5 full-text search indexes.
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

    console.info(`[Entmoot] Headless module initialized (dataDir=${dataDir})`);
  }

  async buildSignedSaitoTx(envelope) {
    const ownPubkey = await this.app.wallet.getPublicKey();
    const tx = await this.app.wallet.createUnsignedTransactionWithDefaultFee(ownPubkey, BigInt(0));
    tx.msg = envelope;
    await tx.sign();
    return tx;
  }

  async propagateSaitoTx(tx) {
    await this.app.network.propagateTransaction(tx);
  }

  applyVerifiedEnvelope(envelope, txSig = null) {
    let result;
    switch (envelope.request) {
      case REQUEST_TYPES.TREE_UPSERT:
        result = this.db.applyTreeUpsert(envelope, txSig);
        if (result.ok && result.status !== 'duplicate') {
          this.sse.publish(
            'tree_upsert',
            {
              tree_id: envelope.data.tree_id,
              list_id: envelope.data.list_id,
              rev: envelope.data.rev,
              status: result.status
            },
            envelope.data.list_id
          );
        }
        return result;

      case REQUEST_TYPES.TREE_DELETE:
        result = this.db.applyTreeDelete(envelope, txSig);
        if (result.ok && result.status !== 'duplicate') {
          this.sse.publish(
            'tree_delete',
            {
              tree_id: envelope.data.tree_id,
              list_id: envelope.data.list_id,
              rev: envelope.data.rev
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

      default:
        return { ok: false, error: `unsupported request: ${envelope.request}` };
    }
  }

  async onConfirmation(blk, tx, confnum) {
    if (this.app.BROWSER || Number(confnum) !== 0 || !this.db) {
      return;
    }

    const txmsg = tx.returnMessage();
    if (!txmsg || txmsg.module !== this.name) {
      return;
    }

    const validated = validateEnvelope(txmsg);
    if (!validated.ok) {
      console.warn(`[Entmoot] Ignoring invalid on-chain tx: ${validated.error}`);
      return;
    }

    if (!verifyCanonical(validated.canonicalString, txmsg.sig, validated.signerPubkey)) {
      console.warn('[Entmoot] Ignoring on-chain tx with invalid author signature');
      return;
    }

    if (validated.request === REQUEST_TYPES.PROFILE_UPDATE) {
      // Phase 2 will verify live slip2 NFT ownership before applying profile_update
      return;
    }

    const applied = this.applyVerifiedEnvelope(txmsg, tx.signature || null);
    if (!applied.ok) {
      console.warn(`[Entmoot] Rejected confirmed tx (${validated.request}): ${applied.error}`);
    } else if (applied.status !== 'duplicate') {
      console.info(
        `[Entmoot] Indexed confirmed ${validated.request} (block=${blk?.id ?? '?'}, status=${applied.status})`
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
