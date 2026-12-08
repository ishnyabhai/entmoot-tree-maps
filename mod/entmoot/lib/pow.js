'use strict';

const crypto = require('node:crypto');

/**
 * Self-hosted ALTCHA-compatible SHA-256 Proof-of-Work challenge issuer & verifier.
 * Zero third-party dependencies, zero cookies, wire-compatible with the official
 * `altcha` browser Web Component.
 */
class PowGate {
  constructor({
    hmacKey = crypto.randomBytes(32).toString('hex'),
    defaultMaxNumber = 50_000,
    challengeTtlMs = 5 * 60 * 1000,
    maxPerPubkeyPerWindow = 30,
    rateWindowMs = 10 * 60 * 1000
  } = {}) {
    this.hmacKey = hmacKey;
    this.defaultMaxNumber = defaultMaxNumber;
    this.challengeTtlMs = challengeTtlMs;
    this.maxPerPubkeyPerWindow = maxPerPubkeyPerWindow;
    this.rateWindowMs = rateWindowMs;
    this.spentSalts = new Map();
    this.pubkeyHits = new Map();
  }

  _hmac(challenge) {
    return crypto.createHmac('sha256', this.hmacKey).update(challenge).digest('hex');
  }

  _pruneExpired(now = Date.now()) {
    for (const [salt, expiresAt] of this.spentSalts.entries()) {
      if (expiresAt <= now) this.spentSalts.delete(salt);
    }
    for (const [pubkey, timestamps] of this.pubkeyHits.entries()) {
      const fresh = timestamps.filter((t) => now - t < this.rateWindowMs);
      if (fresh.length === 0) this.pubkeyHits.delete(pubkey);
      else this.pubkeyHits.set(pubkey, fresh);
    }
  }

  createChallenge({ maxNumber = this.defaultMaxNumber } = {}) {
    const expires = Math.floor((Date.now() + this.challengeTtlMs) / 1000);
    const randomSalt = crypto.randomBytes(12).toString('hex');
    const salt = `${randomSalt}?expires=${expires}`;
    const secretNumber = crypto.randomInt(0, maxNumber + 1);
    const challenge = crypto.createHash('sha256').update(`${salt}${secretNumber}`).digest('hex');
    const signature = this._hmac(challenge);

    return {
      algorithm: 'SHA-256',
      challenge,
      maxnumber: maxNumber,
      salt,
      signature
    };
  }

  /**
   * Helper for tests / CLI clients to solve a challenge synchronously.
   */
  static solveChallenge(challengeObj) {
    const { salt, challenge, maxnumber, algorithm, signature } = challengeObj;
    for (let n = 0; n <= maxnumber; n++) {
      const h = crypto.createHash('sha256').update(`${salt}${n}`).digest('hex');
      if (h === challenge) {
        return Buffer.from(
          JSON.stringify({ algorithm, challenge, number: n, salt, signature }),
          'utf8'
        ).toString('base64');
      }
    }
    throw new Error('Failed to solve challenge within maxnumber');
  }

  verifySolution(payloadBase64) {
    const now = Date.now();
    this._pruneExpired(now);

    if (typeof payloadBase64 !== 'string' || payloadBase64.length === 0 || payloadBase64.length > 2048) {
      return { ok: false, error: 'missing or oversized PoW payload' };
    }

    let parsed;
    try {
      parsed = JSON.parse(Buffer.from(payloadBase64, 'base64').toString('utf8'));
    } catch {
      return { ok: false, error: 'malformed PoW payload' };
    }

    const { algorithm, challenge, number, salt, signature } = parsed || {};
    if (algorithm !== 'SHA-256') {
      return { ok: false, error: 'unsupported PoW algorithm' };
    }
    if (
      typeof challenge !== 'string' ||
      typeof salt !== 'string' ||
      typeof signature !== 'string' ||
      !Number.isInteger(number) ||
      number < 0
    ) {
      return { ok: false, error: 'invalid PoW fields' };
    }

    // Parse expiry from salt query string
    const match = /\?expires=(\d+)$/.exec(salt);
    if (!match) {
      return { ok: false, error: 'PoW salt missing expiry' };
    }
    const expiresMs = Number(match[1]) * 1000;
    if (expiresMs < now) {
      return { ok: false, error: 'PoW challenge expired' };
    }

    // Replay check
    if (this.spentSalts.has(salt)) {
      return { ok: false, error: 'PoW solution already used' };
    }

    // Verify HMAC signature in constant time
    const expectedSig = this._hmac(challenge);
    const sigBuf = Buffer.from(signature, 'hex');
    const expBuf = Buffer.from(expectedSig, 'hex');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return { ok: false, error: 'invalid PoW HMAC signature' };
    }

    // Verify SHA-256(salt + number) === challenge
    const computed = crypto.createHash('sha256').update(`${salt}${number}`).digest('hex');
    if (computed !== challenge) {
      return { ok: false, error: 'invalid PoW number' };
    }

    this.spentSalts.set(salt, expiresMs);
    return { ok: true };
  }

  checkRateLimit(pubkey) {
    const now = Date.now();
    this._pruneExpired(now);
    const hits = this.pubkeyHits.get(pubkey) || [];
    if (hits.length >= this.maxPerPubkeyPerWindow) {
      return { ok: false, error: 'per-author submission rate limit exceeded' };
    }
    hits.push(now);
    this.pubkeyHits.set(pubkey, hits);
    return { ok: true };
  }
}

module.exports = PowGate;
