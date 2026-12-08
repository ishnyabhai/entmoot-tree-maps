'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

function resolveSaitoDep(pkgName) {
  try {
    return require(pkgName);
  } catch {
    // Fallback when running tests or symlinked module outside saito/node
    const candidates = [
      path.resolve(process.cwd(), 'node_modules', pkgName),
      path.resolve(__dirname, '../../../saito/node/node_modules', pkgName)
    ];
    for (const candidate of candidates) {
      try {
        return require(candidate);
      } catch {
        // continue
      }
    }
    throw new Error(`Could not resolve dependency "${pkgName}"`);
  }
}

const blake3 = resolveSaitoDep('blake3');
const secp256k1 = resolveSaitoDep('secp256k1');
const Base58 = resolveSaitoDep('base-58');

const { canonicalJson } = require('./schema');

/**
 * Blake3 32-byte digest matching saito-core/src/core/util/crypto.rs::hash.
 */
function blake3Digest(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return Buffer.from(blake3.hash(buf));
}

function blake3Hex(input) {
  return blake3Digest(input).toString('hex');
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Generate a Saito-compatible secp256k1 keypair.
 * Rejection-samples until base58(compressedPubkey).length === 44,
 * matching saito-core/src/core/util/crypto.rs::generate_keys.
 */
function generateKeypair() {
  for (;;) {
    const privKey = crypto.randomBytes(32);
    if (!secp256k1.privateKeyVerify(privKey)) {
      continue;
    }
    const pubKeyBytes = secp256k1.publicKeyCreate(privKey, true);
    const pubKeyBase58 = Base58.encode(pubKeyBytes);
    if (pubKeyBase58.length === 44) {
      return {
        publicKey: pubKeyBase58,
        privateKey: privKey.toString('hex')
      };
    }
  }
}

/**
 * Sign a UTF-8 message string using Blake3 + compact 64-byte secp256k1 ECDSA.
 * Byte-for-byte compatible with saito-core::crypto::sign / app.crypto.signMessage.
 */
function signMessage(message, privateKeyHex) {
  const digest = blake3Digest(message);
  const privKey = Buffer.from(privateKeyHex, 'hex');
  const { signature } = secp256k1.sign(digest, privKey);
  return Buffer.from(signature).toString('hex');
}

/**
 * Verify a 128-char hex compact secp256k1 signature over blake3(message)
 * against a 44-char Base58 Saito public key.
 */
function verifyMessage(message, sigHex, publicKeyBase58) {
  try {
    if (typeof sigHex !== 'string' || sigHex.length !== 128) {
      return false;
    }
    const sigBytes = Buffer.from(sigHex, 'hex');
    if (sigBytes.length !== 64) {
      return false;
    }
    const pubKeyBytes = Buffer.from(Base58.decode(publicKeyBase58));
    if (pubKeyBytes.length !== 33) {
      return false;
    }
    const digest = blake3Digest(message);
    return secp256k1.verify(digest, sigBytes, pubKeyBytes) === true;
  } catch {
    return false;
  }
}

function signData(data, privateKeyHex) {
  return signMessage(canonicalJson(data), privateKeyHex);
}

function verifyCanonical(canonicalString, sigHex, publicKeyBase58) {
  return verifyMessage(canonicalString, sigHex, publicKeyBase58);
}

module.exports = {
  blake3Digest,
  blake3Hex,
  sha256Hex,
  generateKeypair,
  signMessage,
  verifyMessage,
  signData,
  verifyCanonical
};
