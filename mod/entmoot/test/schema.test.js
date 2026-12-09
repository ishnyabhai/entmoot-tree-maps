'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  canonicalJson,
  validateEnvelope,
  normalizeHandle,
  normalizeTags
} = require('../lib/schema');

const SAMPLE_PUBKEY = 'q6TTBeSStCLXEPoS5TUVAxNiGGnRDZQenpvAXXAfTmtA';
const SAMPLE_SIG = 'a'.repeat(128);
const SAMPLE_SHA256 = 'b'.repeat(64);
const SAMPLE_NFT_ID = '0'.repeat(34) + Buffer.from('entmoot-handle\0\0').toString('hex');
const SAMPLE_UUID = '0194f1c2-7e90-7b2a-9a11-4f8b2d0c8e31';
const SAMPLE_TS = 1765148400000;

test('canonicalJson is invariant to object key insertion order', () => {
  const a = { z: 1, a: { d: true, b: [3, 2, 1] }, m: 'oak' };
  const b = { m: 'oak', a: { b: [3, 2, 1], d: true }, z: 1 };
  assert.equal(canonicalJson(a), canonicalJson(b));
  assert.equal(canonicalJson(a), '{"a":{"b":[3,2,1],"d":true},"m":"oak","z":1}');
});

test('canonicalJson rejects non-finite numbers and undefined properties', () => {
  assert.throws(() => canonicalJson({ lat: Number.NaN }));
  assert.throws(() => canonicalJson({ lat: Infinity }));
  assert.throws(() => canonicalJson({ a: undefined }));
});

test('validateEnvelope accepts a valid public tree_upsert', () => {
  const res = validateEnvelope({
    module: 'Entmoot',
    request: 'tree_upsert',
    data: {
      v: 1,
      tree_id: SAMPLE_UUID,
      rev: 1,
      prev_sig: null,
      list_id: 'public',
      author_pubkey: SAMPLE_PUBKEY,
      ts: SAMPLE_TS,
      visibility: 'public',
      payload: {
        lat: 37.76942,
        lng: -122.48621,
        gps_accuracy_m: 4.5,
        name: 'Grandmother Oak',
        species_common: 'Coast Live Oak',
        species_scientific: 'Quercus agrifolia',
        description: 'Mature specimen beside the west trailhead.',
        attrs: { dbh_cm: 145, health: 'good' },
        photos: [
          {
            sha256: SAMPLE_SHA256,
            thumb_sha256: SAMPLE_SHA256,
            w: 1280,
            h: 960,
            mime: 'image/webp'
          }
        ],
        tags: ['heritage', 'shade']
      }
    },
    opt: { client: 'web-v1' },
    sig: SAMPLE_SIG,
    access_hash: null
  });

  assert.equal(res.ok, true);
  assert.equal(res.signerPubkey, SAMPLE_PUBKEY);
  assert.ok(res.byteLen < 1200, `expected compact payload, got ${res.byteLen} bytes`);
});

test('validateEnvelope rejects invalid coordinates and mismatched revision pointers', () => {
  const badLat = validateEnvelope({
    module: 'Entmoot',
    request: 'tree_upsert',
    data: {
      v: 1,
      tree_id: SAMPLE_UUID,
      rev: 1,
      prev_sig: null,
      list_id: 'public',
      author_pubkey: SAMPLE_PUBKEY,
      ts: SAMPLE_TS,
      visibility: 'public',
      payload: { lat: 95, lng: 0 }
    },
    sig: SAMPLE_SIG,
    access_hash: null
  });
  assert.equal(badLat.ok, false);

  const badRev = validateEnvelope({
    module: 'Entmoot',
    request: 'tree_upsert',
    data: {
      v: 1,
      tree_id: SAMPLE_UUID,
      rev: 2,
      prev_sig: null,
      list_id: 'public',
      author_pubkey: SAMPLE_PUBKEY,
      ts: SAMPLE_TS,
      visibility: 'public',
      payload: { lat: 37.7, lng: -122.4 }
    },
    sig: SAMPLE_SIG,
    access_hash: null
  });
  assert.equal(badRev.ok, false);
});

test('validateEnvelope accepts private_e2e ciphertext and rejects leaked plaintext coords', () => {
  const okPrivate = validateEnvelope({
    module: 'Entmoot',
    request: 'tree_upsert',
    data: {
      v: 1,
      tree_id: SAMPLE_UUID,
      rev: 1,
      prev_sig: null,
      list_id: '0194f1c2-9910-7c11-88aa-1234567890ab',
      author_pubkey: SAMPLE_PUBKEY,
      ts: SAMPLE_TS,
      visibility: 'private_e2e',
      payload: {
        alg: 'AES-256-GCM',
        key_epoch: 1,
        iv: 'MTIzNDU2Nzg5MDEy',
        ciphertext: 'ZW5jcnlwdGVkX3BheWxvYWRfYnl0ZXM='
      }
    },
    sig: SAMPLE_SIG,
    access_hash: null
  });
  assert.equal(okPrivate.ok, true);

  const leakedCoords = validateEnvelope({
    module: 'Entmoot',
    request: 'tree_upsert',
    data: {
      v: 1,
      tree_id: SAMPLE_UUID,
      rev: 1,
      prev_sig: null,
      list_id: '0194f1c2-9910-7c11-88aa-1234567890ab',
      author_pubkey: SAMPLE_PUBKEY,
      ts: SAMPLE_TS,
      visibility: 'private_e2e',
      payload: {
        alg: 'AES-256-GCM',
        key_epoch: 1,
        iv: 'MTIzNDU2Nzg5MDEy',
        ciphertext: 'ZW5jcnlwdGVkX3BheWxvYWRfYnl0ZXM=',
        lat: 37.7,
        lng: -122.4
      }
    },
    sig: SAMPLE_SIG,
    access_hash: null
  });
  assert.equal(leakedCoords.ok, false);
});

test('validateEnvelope validates tree_delete, list_upsert, and profile_update', () => {
  const delRes = validateEnvelope({
    module: 'Entmoot',
    request: 'tree_delete',
    data: {
      v: 1,
      tree_id: SAMPLE_UUID,
      rev: 2,
      prev_sig: SAMPLE_SIG,
      list_id: 'public',
      author_pubkey: SAMPLE_PUBKEY,
      ts: SAMPLE_TS,
      reason: 'duplicate'
    },
    sig: SAMPLE_SIG,
    access_hash: null
  });
  assert.equal(delRes.ok, true);

  const listRes = validateEnvelope({
    module: 'Entmoot',
    request: 'list_upsert',
    data: {
      v: 1,
      list_id: '0194f1c2-9910-7c11-88aa-1234567890ab',
      rev: 1,
      prev_sig: null,
      owner_pubkey: SAMPLE_PUBKEY,
      ts: SAMPLE_TS,
      visibility: 'nft_gated',
      name: 'Bay Area Arborists',
      description: 'Members-only heritage grove list.',
      write_policy: { mode: 'nft_holders', writers: [] },
      nft_gate: { type: 'entmoot-list', creator: SAMPLE_PUBKEY, nft_id: null }
    },
    sig: SAMPLE_SIG,
    access_hash: SAMPLE_SHA256
  });
  assert.equal(listRes.ok, true);

  const profRes = validateEnvelope({
    module: 'Entmoot',
    request: 'profile_update',
    data: {
      v: 1,
      nft_id: SAMPLE_NFT_ID,
      rev: 1,
      prev_sig: null,
      author_pubkey: SAMPLE_PUBKEY,
      ts: SAMPLE_TS,
      handle: 'treebeard',
      display_name: 'Treebeard',
      bio: 'Mapping old-growth oaks.',
      avatar_sha256: null
    },
    sig: SAMPLE_SIG,
    access_hash: null
  });
  assert.equal(profRes.ok, true);
});

test('normalizeHandle and normalizeTags sanitize inputs cleanly', () => {
  assert.equal(normalizeHandle('  TreeBeard  '), 'treebeard');
  assert.deepEqual(normalizeTags([' Heritage ', 'Old Growth!', 'heritage', '']), [
    'heritage',
    'old-growth'
  ]);
});

test('validateEnvelope validates group attrs.quantity bounds and toCsv exports safely', () => {
  const { toCsv, toGeoJson } = require('../lib/api');

  const okGroup = validateEnvelope({
    module: 'Entmoot',
    request: 'tree_upsert',
    data: {
      v: 1,
      tree_id: SAMPLE_UUID,
      rev: 1,
      prev_sig: null,
      list_id: 'public',
      author_pubkey: SAMPLE_PUBKEY,
      ts: SAMPLE_TS,
      visibility: 'public',
      payload: {
        lat: 37.765,
        lng: -122.45,
        name: 'Creekside Grove',
        attrs: { quantity: 14, health: 'excellent' }
      }
    },
    sig: SAMPLE_SIG,
    access_hash: null
  });
  assert.equal(okGroup.ok, true);

  for (const badQty of [0, -3, 1.5, 100001, '12']) {
    const bad = validateEnvelope({
      module: 'Entmoot',
      request: 'tree_upsert',
      data: {
        v: 1,
        tree_id: SAMPLE_UUID,
        rev: 1,
        prev_sig: null,
        list_id: 'public',
        author_pubkey: SAMPLE_PUBKEY,
        ts: SAMPLE_TS,
        visibility: 'public',
        payload: { lat: 37.765, lng: -122.45, attrs: { quantity: badQty } }
      },
      sig: SAMPLE_SIG,
      access_hash: null
    });
    assert.equal(bad.ok, false, `expected quantity=${badQty} to fail`);
  }

  const record = {
    tree_id: SAMPLE_UUID,
    list_id: 'public',
    visibility: 'public',
    original_author: SAMPLE_PUBKEY,
    author_handle: 'treebeard',
    rev: 1,
    tip_sig: SAMPLE_SIG,
    lat: 37.765,
    lng: -122.45,
    name: 'Oak, "North" Grove',
    species_common: 'Coast Live Oak',
    species_scientific: 'Quercus agrifolia',
    description: '=SUM(A1:A2) shaded trail',
    payload: {
      gps_accuracy_m: 4.5,
      attrs: { quantity: 14, health: 'good', fruiting: true, dbh_cm: 95, height_m: 16 },
      tags: ['grove', 'heritage'],
      photos: [{ sha256: SAMPLE_SHA256, thumb_sha256: SAMPLE_SHA256, w: 800, h: 600, mime: 'image/webp' }]
    },
    created_at: SAMPLE_TS,
    updated_at: SAMPLE_TS
  };

  const fc = toGeoJson({ total: 1, limit: 100, offset: 0, items: [record] });
  assert.equal(fc.features[0].properties.quantity, 14);

  const csv = toCsv([record]);
  assert.ok(csv.startsWith('tree_id,name,species_common,species_scientific,quantity,lat,lng,'));
  // Quotes escaped per RFC 4180, quantity=14 included, negative lng preserved, formula escaped
  assert.ok(csv.includes('"Oak, ""North"" Grove"'));
  assert.ok(csv.includes(',14,37.765,-122.45,'));
  assert.ok(csv.includes("'=SUM(A1:A2) shaded trail"));
});
