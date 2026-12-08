'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { verifyMessage } = require('./crypto');
const { canonicalJson } = require('./schema');

const NONCE_TTL_MS = 60 * 1000;
const SESSION_TTL_MS = 15 * 60 * 1000;

function isLoopbackIp(ip = '') {
  const normalized = String(ip).trim();
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1'
  );
}

function getDirStats(dirPath) {
  let files = 0;
  let bytes = 0;
  if (!dirPath || !fs.existsSync(dirPath)) {
    return { files, bytes };
  }
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        files++;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          // ignore
        }
      }
    }
  }
  return { files, bytes };
}

function redactSaitoOptions(options) {
  if (!options || typeof options !== 'object') return {};
  const clone = JSON.parse(JSON.stringify(options));
  if (clone.wallet) {
    delete clone.wallet.privateKey;
    delete clone.wallet.inputs;
    delete clone.wallet.outputs;
  }
  return clone;
}

/**
 * Lightweight, zero-password admin auth & VPS operations controller.
 * Secured by secp256k1 Blake3 challenge-response against ENTMOOT_ADMIN_PUBKEYS
 * plus optional ENTMOOT_ADMIN_LOCALHOST_ONLY=1 enforcement.
 */
class AdminController {
  constructor({
    adminPubkeys = [],
    localhostOnly = false,
    sessionSecret = crypto.randomBytes(32).toString('hex')
  } = {}) {
    this.adminPubkeys = new Set(adminPubkeys.filter(Boolean));
    this.localhostOnly = Boolean(localhostOnly);
    this.sessionSecret = sessionSecret;
    this.nonces = new Map();
    this.startedAt = Date.now();
  }

  _pruneNonces(now = Date.now()) {
    for (const [nonce, exp] of this.nonces.entries()) {
      if (exp <= now) this.nonces.delete(nonce);
    }
  }

  isAuthorizedAdminPubkey(pubkey) {
    return typeof pubkey === 'string' && this.adminPubkeys.has(pubkey);
  }

  issueChallenge() {
    const now = Date.now();
    this._pruneNonces(now);
    const nonce = crypto.randomBytes(24).toString('hex');
    const expiresAt = now + NONCE_TTL_MS;
    this.nonces.set(nonce, expiresAt);
    return { nonce, expiresAt };
  }

  /**
   * Verify signed admin challenge: Blake3+secp256k1 sig over `entmoot-admin-login|${nonce}|${pubkey}`.
   */
  createSession({ pubkey, nonce, sig }) {
    const now = Date.now();
    this._pruneNonces(now);

    if (!this.isAuthorizedAdminPubkey(pubkey)) {
      return { ok: false, status: 403, error: 'pubkey is not in ENTMOOT_ADMIN_PUBKEYS' };
    }
    const exp = this.nonces.get(nonce);
    if (!exp || exp <= now) {
      return { ok: false, status: 401, error: 'invalid or expired admin challenge nonce' };
    }
    this.nonces.delete(nonce); // single-use

    const msg = `entmoot-admin-login|${nonce}|${pubkey}`;
    if (!verifyMessage(msg, sig, pubkey)) {
      return { ok: false, status: 401, error: 'invalid secp256k1 admin signature' };
    }

    const sessionPayload = Buffer.from(
      JSON.stringify({ pubkey, exp: now + SESSION_TTL_MS }),
      'utf8'
    ).toString('base64url');
    const mac = crypto
      .createHmac('sha256', this.sessionSecret)
      .update(sessionPayload)
      .digest('base64url');

    return {
      ok: true,
      token: `${sessionPayload}.${mac}`,
      pubkey,
      expiresAt: now + SESSION_TTL_MS
    };
  }

  verifySessionToken(token) {
    if (typeof token !== 'string' || !token.includes('.')) {
      return null;
    }
    const [payloadB64, mac] = token.split('.');
    if (!payloadB64 || !mac) return null;

    const expectedMac = crypto
      .createHmac('sha256', this.sessionSecret)
      .update(payloadB64)
      .digest('base64url');
    const a = Buffer.from(mac);
    const b = Buffer.from(expectedMac);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }

    try {
      const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
      if (!decoded || decoded.exp <= Date.now() || !this.isAuthorizedAdminPubkey(decoded.pubkey)) {
        return null;
      }
      return decoded;
    } catch {
      return null;
    }
  }
}

function mountAdminRoutes(mod, router, express) {
  const jsonParser = express.json({ limit: '32kb' });

  // Localhost-only guard (when ENTMOOT_ADMIN_LOCALHOST_ONLY=1)
  router.use('/admin', (req, res, next) => {
    if (mod.admin.localhostOnly) {
      const remoteIp = req.socket?.remoteAddress || req.ip || '';
      if (!isLoopbackIp(remoteIp)) {
        return res.status(403).json({
          ok: false,
          error: 'admin API is restricted to localhost (ENTMOOT_ADMIN_LOCALHOST_ONLY=1)'
        });
      }
    }
    next();
  });

  // Public check so UI knows whether the current device key is a configured admin
  router.get('/admin/status', (req, res) => {
    const pubkey = req.query.pubkey ? String(req.query.pubkey) : '';
    res.json({
      ok: true,
      configured: mod.admin.adminPubkeys.size > 0,
      localhostOnly: mod.admin.localhostOnly,
      isAdmin: mod.admin.isAuthorizedAdminPubkey(pubkey)
    });
  });

  router.post('/admin/challenge', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, ...mod.admin.issueChallenge() });
  });

  router.post('/admin/session', jsonParser, (req, res) => {
    const { pubkey, nonce, sig } = req.body || {};
    const result = mod.admin.createSession({ pubkey, nonce, sig });
    if (!result.ok) {
      return res.status(result.status || 401).json({ ok: false, error: result.error });
    }
    return res.json(result);
  });

  // Protected admin routes middleware
  const requireAdmin = (req, res, next) => {
    const auth = req.get('Authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const session = mod.admin.verifySessionToken(token);
    if (!session) {
      return res.status(401).json({ ok: false, error: 'valid admin bearer session required' });
    }
    req.adminPubkey = session.pubkey;
    next();
  };

  router.get('/admin/overview', requireAdmin, async (_req, res) => {
    try {
      const mem = process.memoryUsage();
      const nodePubkey = await mod.app.wallet.getPublicKey();
      const balanceNolan = String((await mod.app.wallet.getBalance()) || '0');
      const peers = (await mod.app.network?.getPeers?.()) || [];
      const latestBlockId = Number((await mod.app.blockchain?.getLatestBlockId?.()) || 0);

      let dbBytes = 0;
      if (mod.db.dbPath && mod.db.dbPath !== ':memory:' && fs.existsSync(mod.db.dbPath)) {
        dbBytes = fs.statSync(mod.db.dbPath).size;
      }
      const mediaStats = getDirStats(mod.media?.baseDir);

      res.json({
        ok: true,
        node: {
          publicKey: nodePubkey,
          balanceNolan,
          peerCount: Array.isArray(peers) ? peers.length : 0,
          latestBlockId,
          uptimeSec: Math.round((Date.now() - mod.admin.startedAt) / 1000)
        },
        memory: {
          rssMb: Math.round(mem.rss / (1024 * 1024)),
          heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
          heapTotalMb: Math.round(mem.heapTotal / (1024 * 1024))
        },
        storage: {
          dbBytes,
          mediaFiles: mediaStats.files,
          mediaBytes: mediaStats.bytes
        },
        stats: mod.db.getStats(),
        config: {
          powDefaultMaxNumber: mod.pow.defaultMaxNumber,
          powMaxPerPubkeyPerWindow: mod.pow.maxPerPubkeyPerWindow,
          localhostOnly: mod.admin.localhostOnly,
          adminCount: mod.admin.adminPubkeys.size
        }
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.get('/admin/trees', requireAdmin, (req, res) => {
    const filter = req.query.filter ? String(req.query.filter) : 'all';
    const limit = req.query.limit ? Number(req.query.limit) : 100;
    const offset = req.query.offset ? Number(req.query.offset) : 0;
    res.json({
      ok: true,
      ...mod.db.listModerationQueue({ filter, limit, offset })
    });
  });

  router.post('/admin/moderate', requireAdmin, jsonParser, (req, res) => {
    const { targetType, targetId, hidden, reason } = req.body || {};
    if (!['tree', 'author'].includes(targetType) || typeof targetId !== 'string' || !targetId) {
      return res.status(400).json({ ok: false, error: 'targetType (tree|author) and targetId required' });
    }
    const result = mod.db.setModHidden({
      targetType,
      targetId,
      hidden: Boolean(hidden),
      reason: reason ? String(reason).slice(0, 200) : null,
      actorPubkey: req.adminPubkey
    });
    mod.sse.publish('tree_upsert', { moderated: true, targetType, targetId, hidden: Boolean(hidden) }, 'all');
    return res.json({ ok: true, ...result });
  });

  router.get('/admin/config', requireAdmin, (_req, res) => {
    res.json({
      ok: true,
      runtime: {
        powDefaultMaxNumber: mod.pow.defaultMaxNumber,
        powMaxPerPubkeyPerWindow: mod.pow.maxPerPubkeyPerWindow,
        localhostOnly: mod.admin.localhostOnly
      },
      saitoOptions: redactSaitoOptions(mod.app.options)
    });
  });

  router.post('/admin/config', requireAdmin, jsonParser, (req, res) => {
    const { powDefaultMaxNumber, powMaxPerPubkeyPerWindow } = req.body || {};
    if (powDefaultMaxNumber !== undefined) {
      const n = Number(powDefaultMaxNumber);
      if (!Number.isInteger(n) || n < 500 || n > 2_000_000) {
        return res.status(400).json({ ok: false, error: 'powDefaultMaxNumber must be 500..2000000' });
      }
      mod.pow.defaultMaxNumber = n;
    }
    if (powMaxPerPubkeyPerWindow !== undefined) {
      const n = Number(powMaxPerPubkeyPerWindow);
      if (!Number.isInteger(n) || n < 1 || n > 10_000) {
        return res.status(400).json({ ok: false, error: 'powMaxPerPubkeyPerWindow must be 1..10000' });
      }
      mod.pow.maxPerPubkeyPerWindow = n;
    }
    res.json({
      ok: true,
      runtime: {
        powDefaultMaxNumber: mod.pow.defaultMaxNumber,
        powMaxPerPubkeyPerWindow: mod.pow.maxPerPubkeyPerWindow
      }
    });
  });

  // Shareable Modtools signed moderation list (publicly readable so 3rd-party nodes can subscribe/fork)
  router.get('/moderation-list', async (_req, res) => {
    try {
      const data = {
        v: 1,
        node_pubkey: await mod.app.wallet.getPublicKey(),
        generated_at: Date.now(),
        ...mod.db.getModerationExport()
      };
      const canonical = canonicalJson(data);
      const privKey = await mod.app.wallet.getPrivateKey();
      const sig = mod.app.crypto.signMessage(canonical, privKey);
      res.json({ ok: true, data, sig });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });
}

module.exports = {
  AdminController,
  mountAdminRoutes,
  isLoopbackIp
};
