'use strict';

const crypto = require('node:crypto');
const { verifyMessage } = require('./crypto');

const RE_BASE58_PUBKEY = /^[1-9A-HJ-NP-Za-km-z]{44}$/;
const NONCE_TTL_MS = 60 * 1000;
const SESSION_TTL_MS = 30 * 60 * 1000;

/**
 * Lightweight, stateless secp256k1 viewer authentication for reading
 * Tier 2 (Private Encrypted) and Tier 3 (Club Pass-Gated) lists.
 *
 * Prevents pubkey spoofing on GET /lists, GET /trees, and GET /trees/:id
 * without requiring passwords, cookies, or a session table.
 */
class ViewerAuth {
  constructor({ sessionSecret = crypto.randomBytes(32).toString('hex') } = {}) {
    this.sessionSecret = sessionSecret;
    this.nonces = new Map();
  }

  _prune(now = Date.now()) {
    for (const [nonce, exp] of this.nonces.entries()) {
      if (exp <= now) this.nonces.delete(nonce);
    }
  }

  issueChallenge() {
    const now = Date.now();
    this._prune(now);
    const nonce = crypto.randomBytes(20).toString('hex');
    const expiresAt = now + NONCE_TTL_MS;
    this.nonces.set(nonce, expiresAt);
    return { nonce, expiresAt };
  }

  createSession({ pubkey, nonce, sig }) {
    const now = Date.now();
    this._prune(now);

    if (typeof pubkey !== 'string' || !RE_BASE58_PUBKEY.test(pubkey)) {
      return { ok: false, status: 400, error: 'invalid 44-char Saito public key' };
    }
    const exp = this.nonces.get(nonce);
    if (!exp || exp <= now) {
      return { ok: false, status: 401, error: 'invalid or expired viewer challenge nonce' };
    }
    this.nonces.delete(nonce);

    const msg = `entmoot-viewer-auth|${nonce}|${pubkey}`;
    if (!verifyMessage(msg, sig, pubkey)) {
      return { ok: false, status: 401, error: 'invalid secp256k1 viewer signature' };
    }

    const payloadB64 = Buffer.from(
      JSON.stringify({ pubkey, exp: now + SESSION_TTL_MS }),
      'utf8'
    ).toString('base64url');
    const mac = crypto
      .createHmac('sha256', this.sessionSecret)
      .update(payloadB64)
      .digest('base64url');

    return {
      ok: true,
      token: `${payloadB64}.${mac}`,
      pubkey,
      expiresAt: now + SESSION_TTL_MS
    };
  }

  verifyBearerHeader(authHeader = '') {
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      return null;
    }
    const token = authHeader.slice(7).trim();
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, mac] = parts;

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
      if (!decoded || decoded.exp <= Date.now() || !RE_BASE58_PUBKEY.test(decoded.pubkey)) {
        return null;
      }
      return decoded.pubkey;
    } catch {
      return null;
    }
  }
}

module.exports = ViewerAuth;
