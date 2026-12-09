'use strict';

const MODULE_NAME = 'Entmoot';
const SCHEMA_VERSION = 1;

const REQUEST_TYPES = Object.freeze({
  TREE_UPSERT: 'tree_upsert',
  TREE_DELETE: 'tree_delete',
  LIST_UPSERT: 'list_upsert',
  PROFILE_UPDATE: 'profile_update'
});

const VISIBILITIES = new Set(['public', 'private_e2e', 'nft_gated', 'curated']);
const ALLOWED_PHOTO_MIMES = new Set(['image/webp', 'image/jpeg', 'image/png']);
const WRITE_MODES = new Set(['open', 'owner_only', 'allowlist', 'nft_holders']);
const MEMBER_ROLES = new Set(['owner', 'editor', 'reader']);

const LIMITS = Object.freeze({
  MAX_TREE_DATA_BYTES: 16 * 1024,
  MAX_SMALL_DATA_BYTES: 2 * 1024,
  MAX_PHOTOS: 8,
  MAX_TAGS: 16,
  MAX_TAG_LEN: 32,
  MAX_NAME_LEN: 120,
  MAX_DESCRIPTION_LEN: 2000,
  MAX_BIO_LEN: 280,
  MAX_MEMBERS: 256,
  MAX_ATTRS_BYTES: 4096
});

const RE_BASE58_PUBKEY = /^[1-9A-HJ-NP-Za-km-z]{44}$/;
const RE_HEX_64 = /^[0-9a-f]{64}$/;
const RE_HEX_66 = /^[0-9a-f]{66}$/;
const RE_HEX_128 = /^[0-9a-f]{128}$/;
const RE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RE_TAG = /^[a-z0-9][a-z0-9-]{0,31}$/;
const RE_HANDLE = /^[a-z0-9][a-z0-9_-]{1,28}[a-z0-9]$/;
const RE_BASE64 = /^[A-Za-z0-9+/]+=*$/;

/**
 * Deterministic JSON serialization with lexicographically sorted object keys.
 * Matches saito-core's canonical_json rules and rejects undefined / non-finite numbers.
 */
function canonicalJson(value) {
  if (value === null) {
    return 'null';
  }
  const type = typeof value;
  if (type === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('canonicalJson cannot serialize non-finite numbers');
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (type === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalJson(item));
    return `[${items.join(',')}]`;
  }
  if (type === 'object') {
    const keys = Object.keys(value).sort();
    const entries = [];
    for (const key of keys) {
      const prop = value[key];
      if (prop === undefined) {
        throw new TypeError(`canonicalJson encountered undefined property: ${key}`);
      }
      entries.push(`${JSON.stringify(key)}:${canonicalJson(prop)}`);
    }
    return `{${entries.join(',')}}`;
  }
  throw new TypeError(`canonicalJson unsupported type: ${type}`);
}

function fail(error) {
  return { ok: false, error };
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isValidPubkey(v) {
  return typeof v === 'string' && RE_BASE58_PUBKEY.test(v);
}

function isValidListId(v) {
  return v === 'public' || (typeof v === 'string' && RE_UUID.test(v));
}

function validateRevision(data) {
  if (!Number.isInteger(data.rev) || data.rev < 1) {
    return 'rev must be an integer >= 1';
  }
  if (data.rev === 1) {
    if (data.prev_sig !== null) {
      return 'prev_sig must be null when rev is 1';
    }
  } else if (typeof data.prev_sig !== 'string' || !RE_HEX_128.test(data.prev_sig)) {
    return 'prev_sig must be a 128-char lowercase hex signature when rev > 1';
  }
  return null;
}

function validateTimestamp(ts) {
  // Reject non-integers, negative timestamps, or far-future dates (> year 3000)
  return Number.isInteger(ts) && ts >= 1_577_836_800_000 && ts <= 32_503_680_000_000;
}

function validateOptionalString(val, maxLen, fieldName) {
  if (val === null || val === undefined) {
    return null;
  }
  if (typeof val !== 'string') {
    return `${fieldName} must be a string or null`;
  }
  if (val.length > maxLen) {
    return `${fieldName} exceeds max length ${maxLen}`;
  }
  return null;
}

function validatePlaintextTreePayload(payload) {
  if (!isPlainObject(payload)) {
    return 'payload must be an object';
  }
  if (typeof payload.lat !== 'number' || !Number.isFinite(payload.lat) || payload.lat < -90 || payload.lat > 90) {
    return 'payload.lat must be a finite number in [-90, 90]';
  }
  if (typeof payload.lng !== 'number' || !Number.isFinite(payload.lng) || payload.lng < -180 || payload.lng > 180) {
    return 'payload.lng must be a finite number in [-180, 180]';
  }
  if (payload.gps_accuracy_m !== null && payload.gps_accuracy_m !== undefined) {
    if (typeof payload.gps_accuracy_m !== 'number' || !Number.isFinite(payload.gps_accuracy_m) || payload.gps_accuracy_m < 0) {
      return 'payload.gps_accuracy_m must be a non-negative number or null';
    }
  }

  for (const [field, maxLen] of [
    ['name', LIMITS.MAX_NAME_LEN],
    ['species_common', LIMITS.MAX_NAME_LEN],
    ['species_scientific', LIMITS.MAX_NAME_LEN],
    ['description', LIMITS.MAX_DESCRIPTION_LEN]
  ]) {
    const err = validateOptionalString(payload[field], maxLen, `payload.${field}`);
    if (err) return err;
  }

  if (payload.attrs !== undefined && payload.attrs !== null) {
    if (!isPlainObject(payload.attrs)) {
      return 'payload.attrs must be a plain object';
    }
    if (payload.attrs.quantity !== undefined && payload.attrs.quantity !== null) {
      const q = payload.attrs.quantity;
      if (!Number.isInteger(q) || q < 1 || q > 100_000) {
        return 'payload.attrs.quantity must be an integer in [1, 100000]';
      }
    }
    if (Buffer.byteLength(JSON.stringify(payload.attrs), 'utf8') > LIMITS.MAX_ATTRS_BYTES) {
      return `payload.attrs exceeds ${LIMITS.MAX_ATTRS_BYTES} bytes`;
    }
  }

  if (payload.photos !== undefined) {
    if (!Array.isArray(payload.photos) || payload.photos.length > LIMITS.MAX_PHOTOS) {
      return `payload.photos must be an array of at most ${LIMITS.MAX_PHOTOS} items`;
    }
    for (let i = 0; i < payload.photos.length; i++) {
      const photo = payload.photos[i];
      if (!isPlainObject(photo)) {
        return `payload.photos[${i}] must be an object`;
      }
      if (typeof photo.sha256 !== 'string' || !RE_HEX_64.test(photo.sha256)) {
        return `payload.photos[${i}].sha256 must be 64-char lowercase hex`;
      }
      if (typeof photo.thumb_sha256 !== 'string' || !RE_HEX_64.test(photo.thumb_sha256)) {
        return `payload.photos[${i}].thumb_sha256 must be 64-char lowercase hex`;
      }
      if (!Number.isInteger(photo.w) || photo.w < 1 || photo.w > 4096) {
        return `payload.photos[${i}].w must be an integer in [1, 4096]`;
      }
      if (!Number.isInteger(photo.h) || photo.h < 1 || photo.h > 4096) {
        return `payload.photos[${i}].h must be an integer in [1, 4096]`;
      }
      if (!ALLOWED_PHOTO_MIMES.has(photo.mime)) {
        return `payload.photos[${i}].mime must be image/webp, image/jpeg, or image/png`;
      }
    }
  }

  if (payload.tags !== undefined) {
    if (!Array.isArray(payload.tags) || payload.tags.length > LIMITS.MAX_TAGS) {
      return `payload.tags must be an array of at most ${LIMITS.MAX_TAGS} items`;
    }
    for (let i = 0; i < payload.tags.length; i++) {
      const tag = payload.tags[i];
      if (typeof tag !== 'string' || !RE_TAG.test(tag)) {
        return `payload.tags[${i}] must match ${RE_TAG}`;
      }
    }
  }

  return null;
}

function validatePrivateE2ePayload(payload) {
  if (!isPlainObject(payload)) {
    return 'private_e2e payload must be an object';
  }
  if (payload.alg !== 'AES-256-GCM') {
    return 'private_e2e payload.alg must be AES-256-GCM';
  }
  if (!Number.isInteger(payload.key_epoch) || payload.key_epoch < 1) {
    return 'private_e2e payload.key_epoch must be an integer >= 1';
  }
  if (typeof payload.iv !== 'string' || payload.iv.length < 12 || !RE_BASE64.test(payload.iv)) {
    return 'private_e2e payload.iv must be valid base64';
  }
  if (typeof payload.ciphertext !== 'string' || payload.ciphertext.length < 16 || !RE_BASE64.test(payload.ciphertext)) {
    return 'private_e2e payload.ciphertext must be valid base64';
  }
  // Ensure plaintext coordinates are never leaked alongside ciphertext
  if ('lat' in payload || 'lng' in payload) {
    return 'private_e2e payload must not include plaintext lat/lng';
  }
  return null;
}

function validateTreeUpsertData(data) {
  if (typeof data.tree_id !== 'string' || !RE_UUID.test(data.tree_id)) {
    return 'tree_id must be a valid UUID';
  }
  const revErr = validateRevision(data);
  if (revErr) return revErr;
  if (!isValidListId(data.list_id)) {
    return 'list_id must be "public" or a valid UUID';
  }
  if (!isValidPubkey(data.author_pubkey)) {
    return 'author_pubkey must be a 44-char base58 Saito public key';
  }
  if (!validateTimestamp(data.ts)) {
    return 'ts must be a valid Unix epoch millisecond timestamp';
  }
  if (!VISIBILITIES.has(data.visibility)) {
    return 'visibility must be public, private_e2e, nft_gated, or curated';
  }
  if (data.list_id === 'public' && data.visibility !== 'public') {
    return 'list_id "public" requires visibility "public"';
  }
  if (data.visibility === 'private_e2e') {
    return validatePrivateE2ePayload(data.payload);
  }
  return validatePlaintextTreePayload(data.payload);
}

function validateTreeDeleteData(data) {
  if (typeof data.tree_id !== 'string' || !RE_UUID.test(data.tree_id)) {
    return 'tree_id must be a valid UUID';
  }
  if (!Number.isInteger(data.rev) || data.rev < 2) {
    return 'tree_delete rev must be an integer >= 2';
  }
  if (typeof data.prev_sig !== 'string' || !RE_HEX_128.test(data.prev_sig)) {
    return 'tree_delete prev_sig must be a 128-char lowercase hex signature';
  }
  if (!isValidListId(data.list_id)) {
    return 'list_id must be "public" or a valid UUID';
  }
  if (!isValidPubkey(data.author_pubkey)) {
    return 'author_pubkey must be a 44-char base58 Saito public key';
  }
  if (!validateTimestamp(data.ts)) {
    return 'ts must be a valid Unix epoch millisecond timestamp';
  }
  return validateOptionalString(data.reason, 200, 'reason');
}

function validateListUpsertData(data) {
  if (typeof data.list_id !== 'string' || !RE_UUID.test(data.list_id)) {
    return 'list_upsert list_id must be a valid UUID (cannot overwrite reserved "public" list)';
  }
  const revErr = validateRevision(data);
  if (revErr) return revErr;
  if (!isValidPubkey(data.owner_pubkey)) {
    return 'owner_pubkey must be a 44-char base58 Saito public key';
  }
  if (!validateTimestamp(data.ts)) {
    return 'ts must be a valid Unix epoch millisecond timestamp';
  }
  if (!['private_e2e', 'nft_gated', 'curated'].includes(data.visibility)) {
    return 'list_upsert visibility must be private_e2e, nft_gated, or curated';
  }
  if (typeof data.name !== 'string' || data.name.trim().length === 0 || data.name.length > LIMITS.MAX_NAME_LEN) {
    return `name must be a non-empty string up to ${LIMITS.MAX_NAME_LEN} chars`;
  }
  const descErr = validateOptionalString(data.description, LIMITS.MAX_DESCRIPTION_LEN, 'description');
  if (descErr) return descErr;

  if (!isPlainObject(data.write_policy) || !WRITE_MODES.has(data.write_policy.mode)) {
    return 'write_policy.mode must be open, owner_only, allowlist, or nft_holders';
  }
  if (data.write_policy.writers !== undefined) {
    if (!Array.isArray(data.write_policy.writers) || data.write_policy.writers.length > LIMITS.MAX_MEMBERS) {
      return `write_policy.writers must be an array of at most ${LIMITS.MAX_MEMBERS} pubkeys`;
    }
    for (const pk of data.write_policy.writers) {
      if (!isValidPubkey(pk)) {
        return 'write_policy.writers contains an invalid pubkey';
      }
    }
  }

  if (data.visibility === 'nft_gated') {
    if (!isPlainObject(data.nft_gate)) {
      return 'nft_gated list requires nft_gate object';
    }
    if (typeof data.nft_gate.type !== 'string' || data.nft_gate.type.length === 0 || data.nft_gate.type.length > 16) {
      return 'nft_gate.type must be a 1–16 char UTF-8 string';
    }
    if (!isValidPubkey(data.nft_gate.creator)) {
      return 'nft_gate.creator must be a 44-char base58 Saito public key';
    }
    if (data.nft_gate.nft_id !== null && data.nft_gate.nft_id !== undefined) {
      if (typeof data.nft_gate.nft_id !== 'string' || !RE_HEX_66.test(data.nft_gate.nft_id)) {
        return 'nft_gate.nft_id must be 66-char lowercase hex or null';
      }
    }
  }

  if (data.visibility === 'private_e2e') {
    if (!Number.isInteger(data.key_epoch) || data.key_epoch < 1) {
      return 'private_e2e list requires key_epoch >= 1';
    }
    if (!Array.isArray(data.members) || data.members.length === 0 || data.members.length > LIMITS.MAX_MEMBERS) {
      return `private_e2e list requires 1..${LIMITS.MAX_MEMBERS} members`;
    }
    for (let i = 0; i < data.members.length; i++) {
      const m = data.members[i];
      if (!isPlainObject(m) || !isValidPubkey(m.pubkey) || !MEMBER_ROLES.has(m.role)) {
        return `members[${i}] has invalid pubkey or role`;
      }
      if (typeof m.wrapped_key !== 'string' || !RE_BASE64.test(m.wrapped_key)) {
        return `members[${i}].wrapped_key must be valid base64`;
      }
      if (typeof m.iv !== 'string' || !RE_BASE64.test(m.iv)) {
        return `members[${i}].iv must be valid base64`;
      }
    }
  }

  return null;
}

function validateProfileUpdateData(data) {
  if (typeof data.nft_id !== 'string' || !RE_HEX_66.test(data.nft_id)) {
    return 'nft_id must be a 66-char lowercase hex NFT id';
  }
  const revErr = validateRevision(data);
  if (revErr) return revErr;
  if (!isValidPubkey(data.author_pubkey)) {
    return 'author_pubkey must be a 44-char base58 Saito public key';
  }
  if (!validateTimestamp(data.ts)) {
    return 'ts must be a valid Unix epoch millisecond timestamp';
  }
  if (typeof data.handle !== 'string' || !RE_HANDLE.test(data.handle)) {
    return `handle must match ${RE_HANDLE}`;
  }
  const dnErr = validateOptionalString(data.display_name, 60, 'display_name');
  if (dnErr) return dnErr;
  const bioErr = validateOptionalString(data.bio, LIMITS.MAX_BIO_LEN, 'bio');
  if (bioErr) return bioErr;
  if (data.avatar_sha256 !== null && data.avatar_sha256 !== undefined) {
    if (typeof data.avatar_sha256 !== 'string' || !RE_HEX_64.test(data.avatar_sha256)) {
      return 'avatar_sha256 must be 64-char lowercase hex or null';
    }
  }
  return null;
}

/**
 * Validate a complete Entmoot transaction message envelope (structural + size checks).
 * Cryptographic signature verification is executed separately against canonicalString.
 */
function validateEnvelope(msg) {
  if (!isPlainObject(msg)) {
    return fail('envelope must be a JSON object');
  }
  if (msg.module !== MODULE_NAME) {
    return fail(`module must be "${MODULE_NAME}"`);
  }
  if (!isPlainObject(msg.data)) {
    return fail('data must be an object');
  }
  if (msg.data.v !== SCHEMA_VERSION) {
    return fail(`data.v must be ${SCHEMA_VERSION}`);
  }
  if (typeof msg.sig !== 'string' || !RE_HEX_128.test(msg.sig)) {
    return fail('sig must be a 128-char lowercase hex compact secp256k1 signature');
  }
  if (msg.access_hash !== null && msg.access_hash !== undefined) {
    if (typeof msg.access_hash !== 'string' || !RE_HEX_64.test(msg.access_hash)) {
      return fail('access_hash must be a 64-char lowercase hex Blake3 digest or null');
    }
  }

  let canonicalString;
  try {
    canonicalString = canonicalJson(msg.data);
  } catch (err) {
    return fail(`canonicalization failed: ${err.message}`);
  }

  const byteLen = Buffer.byteLength(canonicalString, 'utf8');
  let err = null;
  let signerPubkey = null;

  switch (msg.request) {
    case REQUEST_TYPES.TREE_UPSERT:
      if (byteLen > LIMITS.MAX_TREE_DATA_BYTES) {
        return fail(`data exceeds ${LIMITS.MAX_TREE_DATA_BYTES} bytes`);
      }
      err = validateTreeUpsertData(msg.data);
      signerPubkey = msg.data.author_pubkey;
      break;

    case REQUEST_TYPES.TREE_DELETE:
      if (byteLen > LIMITS.MAX_SMALL_DATA_BYTES) {
        return fail(`data exceeds ${LIMITS.MAX_SMALL_DATA_BYTES} bytes`);
      }
      err = validateTreeDeleteData(msg.data);
      signerPubkey = msg.data.author_pubkey;
      break;

    case REQUEST_TYPES.LIST_UPSERT:
      if (byteLen > LIMITS.MAX_TREE_DATA_BYTES) {
        return fail(`data exceeds ${LIMITS.MAX_TREE_DATA_BYTES} bytes`);
      }
      err = validateListUpsertData(msg.data);
      signerPubkey = msg.data.owner_pubkey;
      break;

    case REQUEST_TYPES.PROFILE_UPDATE:
      if (byteLen > LIMITS.MAX_SMALL_DATA_BYTES) {
        return fail(`data exceeds ${LIMITS.MAX_SMALL_DATA_BYTES} bytes`);
      }
      err = validateProfileUpdateData(msg.data);
      signerPubkey = msg.data.author_pubkey;
      break;

    default:
      return fail(`unsupported request type: ${String(msg.request)}`);
  }

  if (err) {
    return fail(err);
  }

  return {
    ok: true,
    request: msg.request,
    signerPubkey,
    canonicalString,
    byteLen
  };
}

function normalizeHandle(handle) {
  return String(handle || '').trim().toLowerCase();
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of tags) {
    const cleaned = String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, LIMITS.MAX_TAG_LEN);
    if (cleaned && RE_TAG.test(cleaned) && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
      if (out.length >= LIMITS.MAX_TAGS) break;
    }
  }
  return out;
}

module.exports = {
  MODULE_NAME,
  SCHEMA_VERSION,
  REQUEST_TYPES,
  LIMITS,
  canonicalJson,
  validateEnvelope,
  normalizeHandle,
  normalizeTags
};
