'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { generateKeypair, signData, signMessage } = require('../lib/crypto');
const EntmootDatabase = require('../lib/database');
const {
  NFT_TYPE_HANDLE,
  SLIP_TYPE_BOUND,
  SLIP_TYPE_NORMAL,
  TX_TYPE_BOUND,
  buildFallbackNftId,
  extractBoundNftTuples,
  extractNftType,
  verifyTrackedNftOwner
} = require('../lib/nft');
const { AdminController, isLoopbackIp } = require('../lib/admin');

function signedEnvelope(request, data, privKey) {
  return {
    module: 'Entmoot',
    request,
    data,
    opt: { client: 'test-v1' },
    sig: signData(data, privKey),
    access_hash: null
  };
}

test('nft: parses 3-slip Bound-UTXO tuples and extracts trailing 16-byte nft_type', () => {
  const sponsor = generateKeypair();
  const alice = generateKeypair();
  const nftId = buildFallbackNftId(alice.publicKey, NFT_TYPE_HANDLE, 42);

  assert.equal(nftId.length, 66);
  assert.equal(extractNftType(nftId), NFT_TYPE_HANDLE);

  const mockBoundTx = {
    type: TX_TYPE_BOUND,
    to: [
      { type: SLIP_TYPE_BOUND, amount: 1n, publicKey: sponsor.publicKey, utxo_key: 'u1' },
      { type: SLIP_TYPE_NORMAL, amount: 10000n, publicKey: alice.publicKey, utxo_key: 'u2' },
      { type: SLIP_TYPE_BOUND, amount: 0n, publicKey: nftId, utxo_key: 'u3' }
    ]
  };

  const tuples = extractBoundNftTuples(mockBoundTx);
  assert.equal(tuples.length, 1);
  assert.equal(tuples[0].nft_id, nftId);
  assert.equal(tuples[0].nft_type, NFT_TYPE_HANDLE);
  assert.equal(tuples[0].creator_pubkey, sponsor.publicKey);
  assert.equal(tuples[0].owner_pubkey, alice.publicKey);
  assert.equal(tuples[0].quantity, '1');
  assert.equal(tuples[0].deposit_nolan, '10000');
});

test('nft + profiles: transferable Username NFT moves edit rights to new slip2 owner', () => {
  const db = new EntmootDatabase(':memory:');
  const sponsor = generateKeypair();
  const alice = generateKeypair();
  const bob = generateKeypair();
  const nftId = buildFallbackNftId(alice.publicKey, NFT_TYPE_HANDLE, 99);

  // Mint to Alice
  db.upsertNftTracking({
    nft_id: nftId,
    nft_type: NFT_TYPE_HANDLE,
    creator_pubkey: sponsor.publicKey,
    owner_pubkey: alice.publicKey,
    quantity: '1',
    deposit_nolan: '10000',
    utxokey1: 'a1',
    utxokey2: 'a2',
    utxokey3: 'a3'
  });

  assert.equal(verifyTrackedNftOwner(db, nftId, alice.publicKey).ok, true);
  assert.equal(verifyTrackedNftOwner(db, nftId, bob.publicKey).ok, false);

  // Alice sets rev 1 handle
  const rev1 = signedEnvelope(
    'profile_update',
    {
      v: 1,
      nft_id: nftId,
      rev: 1,
      prev_sig: null,
      author_pubkey: alice.publicKey,
      ts: 1765148400000,
      handle: 'old_oak',
      display_name: 'Alice',
      bio: null,
      avatar_sha256: null
    },
    alice.privateKey
  );
  assert.equal(db.applyProfileUpdate(rev1).ok, true);
  assert.equal(db.getProfile('@old_oak').owner_pubkey, alice.publicKey);

  // Simulate on-chain Bound-UTXO transfer from Alice -> Bob (new slip2 owner)
  db.upsertNftTracking({
    nft_id: nftId,
    nft_type: NFT_TYPE_HANDLE,
    creator_pubkey: sponsor.publicKey,
    owner_pubkey: bob.publicKey,
    quantity: '1',
    deposit_nolan: '10000',
    utxokey1: 'b1',
    utxokey2: 'b2',
    utxokey3: 'b3'
  });

  // Alice can NO LONGER edit; Bob CAN edit!
  assert.equal(verifyTrackedNftOwner(db, nftId, alice.publicKey).ok, false);
  assert.equal(verifyTrackedNftOwner(db, nftId, bob.publicKey).ok, true);
  assert.equal(db.getProfile('@old_oak').owner_pubkey, bob.publicKey);

  const rev2Bob = signedEnvelope(
    'profile_update',
    {
      v: 1,
      nft_id: nftId,
      rev: 2,
      prev_sig: rev1.sig,
      author_pubkey: bob.publicKey,
      ts: 1765148500000,
      handle: 'new_cedar',
      display_name: 'Bob',
      bio: 'New holder',
      avatar_sha256: null
    },
    bob.privateKey
  );
  assert.equal(db.applyProfileUpdate(rev2Bob).ok, true);
  assert.equal(db.getProfile(bob.publicKey).handle, 'new_cedar');
  assert.equal(db.isHandleAvailable('old_oak'), true);
  assert.equal(db.isHandleAvailable('new_cedar'), false);

  db.close();
});

test('database: crowdsourced species autocomplete ranks by frequency and filters by prefix', () => {
  const db = new EntmootDatabase(':memory:');
  const alice = generateKeypair();

  const samples = [
    ['0194f1c2-0001-7000-8000-000000000101', 'Coast Live Oak', 'Quercus agrifolia'],
    ['0194f1c2-0002-7000-8000-000000000102', 'Coast Live Oak', 'Quercus agrifolia'],
    ['0194f1c2-0003-7000-8000-000000000103', 'Coast Redwood', 'Sequoia sempervirens']
  ];
  for (const [tree_id, species_common, species_scientific] of samples) {
    db.applyTreeUpsert(
      signedEnvelope(
        'tree_upsert',
        {
          v: 1,
          tree_id,
          rev: 1,
          prev_sig: null,
          list_id: 'public',
          author_pubkey: alice.publicKey,
          ts: 1765148400000,
          visibility: 'public',
          payload: { lat: 37.77, lng: -122.48, species_common, species_scientific }
        },
        alice.privateKey
      )
    );
  }

  const all = db.getSpeciesSuggestions('');
  assert.equal(all.length, 2);
  assert.equal(all[0].species_common, 'Coast Live Oak');
  assert.equal(all[0].count, 2);

  const filtered = db.getSpeciesSuggestions('sequoia');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].species_common, 'Coast Redwood');

  db.close();
});

test('admin: pubkey challenge-response auth, single-use nonce, session verification, and loopback check', () => {
  const adminKey = generateKeypair();
  const intruder = generateKeypair();
  const ctrl = new AdminController({
    adminPubkeys: [adminKey.publicKey],
    localhostOnly: true
  });

  assert.equal(isLoopbackIp('127.0.0.1'), true);
  assert.equal(isLoopbackIp('::1'), true);
  assert.equal(isLoopbackIp('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackIp('203.0.113.5'), false);

  const { nonce } = ctrl.issueChallenge();

  // Intruder rejected
  const badKey = ctrl.createSession({
    pubkey: intruder.publicKey,
    nonce,
    sig: signMessage(`entmoot-admin-login|${nonce}|${intruder.publicKey}`, intruder.privateKey)
  });
  assert.equal(badKey.ok, false);
  assert.equal(badKey.status, 403);

  // Admin succeeds
  const ok = ctrl.createSession({
    pubkey: adminKey.publicKey,
    nonce,
    sig: signMessage(`entmoot-admin-login|${nonce}|${adminKey.publicKey}`, adminKey.privateKey)
  });
  assert.equal(ok.ok, true);
  assert.ok(ok.token);

  // Nonce cannot be replayed
  const replay = ctrl.createSession({
    pubkey: adminKey.publicKey,
    nonce,
    sig: signMessage(`entmoot-admin-login|${nonce}|${adminKey.publicKey}`, adminKey.privateKey)
  });
  assert.equal(replay.ok, false);

  // Valid token verifies, tampered token fails
  assert.equal(ctrl.verifySessionToken(ok.token).pubkey, adminKey.publicKey);
  assert.equal(ctrl.verifySessionToken(ok.token + 'x'), null);
});
