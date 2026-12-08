'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { generateKeypair, signData, signMessage, sha256Hex } = require('../lib/crypto');
const EntmootDatabase = require('../lib/database');
const { MediaStore } = require('../lib/media');
const ViewerAuth = require('../lib/viewer-auth');
const {
  NFT_TYPE_LIST,
  buildFallbackNftId,
  buildListAccessScript,
  computeScriptHash,
  hasListPassAccess
} = require('../lib/nft');

function signedEnvelope(request, data, privKey, accessHash = null) {
  return {
    module: 'Entmoot',
    request,
    data,
    opt: { client: 'test-v1' },
    sig: signData(data, privKey),
    access_hash: accessHash
  };
}

test('tier 2 private_e2e: only owner/editors can write, members see wrapped key, non-members see nothing', () => {
  const db = new EntmootDatabase(':memory:');
  const owner = generateKeypair();
  const editor = generateKeypair();
  const reader = generateKeypair();
  const outsider = generateKeypair();
  const listId = '0194f1c2-2222-7000-8000-000000000222';

  const manifest = signedEnvelope(
    'list_upsert',
    {
      v: 1,
      list_id: listId,
      rev: 1,
      prev_sig: null,
      owner_pubkey: owner.publicKey,
      ts: 1765148400000,
      visibility: 'private_e2e',
      name: 'Secret Fig Groves',
      description: 'Private foraging list',
      write_policy: { mode: 'owner_only', writers: [] },
      key_epoch: 1,
      members: [
        { pubkey: owner.publicKey, role: 'owner', wrapped_key: 'b3duZXJrZXk=', iv: 'MTIzNDU2Nzg5MDEy' },
        { pubkey: editor.publicKey, role: 'editor', wrapped_key: 'ZWRpdG9ya2V5', iv: 'MTIzNDU2Nzg5MDEy' },
        { pubkey: reader.publicKey, role: 'reader', wrapped_key: 'cmVhZGVya2V5', iv: 'MTIzNDU2Nzg5MDEy' }
      ]
    },
    owner.privateKey
  );
  assert.equal(db.applyListUpsert(manifest).status, 'created');

  // Outsider & anonymous viewers MUST NOT see the private list
  assert.equal(db.listPublicLists(null).some((l) => l.list_id === listId), false);
  assert.equal(db.listPublicLists(outsider.publicKey).some((l) => l.list_id === listId), false);

  // Editor sees the list + their wrapped key + role
  const editorLists = db.listPublicLists(editor.publicKey);
  const found = editorLists.find((l) => l.list_id === listId);
  assert.ok(found);
  assert.equal(found.my_role, 'editor');
  assert.equal(found.my_wrapped_key.wrapped_key, 'ZWRpdG9ya2V5');

  // Editor can add encrypted tree; Reader & Outsider cannot
  const encryptedPayload = {
    alg: 'AES-256-GCM',
    key_epoch: 1,
    iv: 'MTIzNDU2Nzg5MDEy',
    ciphertext: 'ZW5jcnlwdGVkX3RyZWVfZGF0YQ=='
  };

  assert.equal(
    db.applyTreeUpsert(
      signedEnvelope(
        'tree_upsert',
        {
          v: 1,
          tree_id: '0194f1c2-2222-7000-8000-000000000001',
          rev: 1,
          prev_sig: null,
          list_id: listId,
          author_pubkey: editor.publicKey,
          ts: 1765148410000,
          visibility: 'private_e2e',
          payload: encryptedPayload
        },
        editor.privateKey
      )
    ).status,
    'created'
  );

  assert.equal(
    db.applyTreeUpsert(
      signedEnvelope(
        'tree_upsert',
        {
          v: 1,
          tree_id: '0194f1c2-2222-7000-8000-000000000002',
          rev: 1,
          prev_sig: null,
          list_id: listId,
          author_pubkey: reader.publicKey,
          ts: 1765148420000,
          visibility: 'private_e2e',
          payload: encryptedPayload
        },
        reader.privateKey
      )
    ).ok,
    false
  );

  db.close();
});

test('tier 4 curated public: anyone can read, only owner/allowlisted writers can publish', () => {
  const db = new EntmootDatabase(':memory:');
  const cityAdmin = generateKeypair();
  const arborist = generateKeypair();
  const rando = generateKeypair();
  const listId = '0194f1c2-4444-7000-8000-000000000444';

  db.applyListUpsert(
    signedEnvelope(
      'list_upsert',
      {
        v: 1,
        list_id: listId,
        rev: 1,
        prev_sig: null,
        owner_pubkey: cityAdmin.publicKey,
        ts: 1765148400000,
        visibility: 'curated',
        name: 'Municipal Heritage Trees',
        description: 'Verified city landmark trees',
        write_policy: { mode: 'allowlist', writers: [arborist.publicKey] }
      },
      cityAdmin.privateKey
    )
  );

  // Allowlisted arborist succeeds
  assert.equal(
    db.applyTreeUpsert(
      signedEnvelope(
        'tree_upsert',
        {
          v: 1,
          tree_id: '0194f1c2-4444-7000-8000-000000000001',
          rev: 1,
          prev_sig: null,
          list_id: listId,
          author_pubkey: arborist.publicKey,
          ts: 1765148410000,
          visibility: 'curated',
          payload: { lat: 37.77, lng: -122.42, name: 'City Hall Magnolia' }
        },
        arborist.privateKey
      )
    ).status,
    'created'
  );

  // Random user rejected
  assert.equal(
    db.applyTreeUpsert(
      signedEnvelope(
        'tree_upsert',
        {
          v: 1,
          tree_id: '0194f1c2-4444-7000-8000-000000000002',
          rev: 1,
          prev_sig: null,
          list_id: listId,
          author_pubkey: rando.publicKey,
          ts: 1765148420000,
          visibility: 'curated',
          payload: { lat: 37.77, lng: -122.42, name: 'Unauthorized Pin' }
        },
        rando.privateKey
      )
    ).ok,
    false
  );

  // Anyone can read curated list publicly
  assert.equal(db.queryTrees({ list: listId }).total, 1);

  db.close();
});

test('tier 3 club pass-gated: RustScript CHECKOWNNFTWHERE + Split NFT gates read and write access', () => {
  const db = new EntmootDatabase(':memory:');
  const sponsor = generateKeypair();
  const founder = generateKeypair();
  const member = generateKeypair();
  const nonMember = generateKeypair();
  const listId = '0194f1c2-3333-7000-8000-000000000333';
  const nftId = buildFallbackNftId(founder.publicKey, NFT_TYPE_LIST, 777);

  const script = buildListAccessScript({ creator: sponsor.publicKey, nftId });
  assert.equal(script.op, 'AND');
  assert.equal(script.args[0].op, 'CHECKOWNNFTWHERE');
  assert.equal(script.args[1].op, 'CHECKFIELD');
  assert.equal(script.args[1].value, nftId);

  // Script hash ignores witness keys (matches saito-core Script::hash)
  const hashNoWitness = computeScriptHash(null, script);
  const withWitness = JSON.parse(JSON.stringify(script));
  withWitness.args[0].witness = { utxokey1: 'a', utxokey2: 'b', utxokey3: 'c' };
  assert.equal(computeScriptHash(null, withWitness), hashNoWitness);

  db.applyListUpsert(
    signedEnvelope(
      'list_upsert',
      {
        v: 1,
        list_id: listId,
        rev: 1,
        prev_sig: null,
        owner_pubkey: founder.publicKey,
        ts: 1765148400000,
        visibility: 'nft_gated',
        name: 'Bay Area Foraging Guild',
        description: 'Holders of guild pass NFT',
        write_policy: { mode: 'nft_holders', writers: [] },
        nft_gate: { type: NFT_TYPE_LIST, creator: sponsor.publicKey, nft_id: nftId }
      },
      founder.privateKey,
      hashNoWitness
    )
  );

  const list = db.getListById(listId);
  assert.equal(hasListPassAccess(db, list, founder.publicKey), true);
  assert.equal(hasListPassAccess(db, list, member.publicKey), false);
  assert.equal(hasListPassAccess(db, list, nonMember.publicKey), false);

  // Transfer Split NFT slice to member -> member gains both read & write access!
  db.upsertNftTracking({
    nft_id: nftId,
    nft_type: NFT_TYPE_LIST,
    creator_pubkey: sponsor.publicKey,
    owner_pubkey: member.publicKey,
    quantity: '1',
    deposit_nolan: '10000'
  });

  assert.equal(hasListPassAccess(db, list, member.publicKey), true);
  assert.equal(hasListPassAccess(db, list, nonMember.publicKey), false);

  assert.equal(
    db.applyTreeUpsert(
      signedEnvelope(
        'tree_upsert',
        {
          v: 1,
          tree_id: '0194f1c2-3333-7000-8000-000000000001',
          rev: 1,
          prev_sig: null,
          list_id: listId,
          author_pubkey: member.publicKey,
          ts: 1765148410000,
          visibility: 'nft_gated',
          payload: { lat: 37.8, lng: -122.4, name: 'Guild Chestnut' }
        },
        member.privateKey,
        hashNoWitness
      )
    ).status,
    'created'
  );

  assert.equal(
    db.applyTreeUpsert(
      signedEnvelope(
        'tree_upsert',
        {
          v: 1,
          tree_id: '0194f1c2-3333-7000-8000-000000000002',
          rev: 1,
          prev_sig: null,
          list_id: listId,
          author_pubkey: nonMember.publicKey,
          ts: 1765148420000,
          visibility: 'nft_gated',
          payload: { lat: 37.8, lng: -122.4, name: 'Trespasser Tree' }
        },
        nonMember.privateKey,
        hashNoWitness
      )
    ).ok,
    false
  );

  db.close();
});

test('media: stores and locates opaque AES-GCM encrypted blobs by SHA-256', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'entmoot-enc-media-'));
  try {
    const store = new MediaStore(tmpDir);
    const cipherBytes = Buffer.from('0123456789abcdef0123456789abcdef_opaque_ciphertext');
    const hash = sha256Hex(cipherBytes);

    assert.equal(store.putEncrypted(cipherBytes, '0'.repeat(64)).ok, false);
    const saved = store.putEncrypted(cipherBytes, hash);
    assert.equal(saved.ok, true);
    assert.equal(saved.sha256, hash);

    const located = store.locateEncrypted(hash);
    assert.ok(located);
    assert.equal(fs.readFileSync(located.filePath).equals(cipherBytes), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('viewer-auth: issues signed secp256k1 bearer sessions and rejects forged/replayed challenges', () => {
  const auth = new ViewerAuth();
  const alice = generateKeypair();
  const bob = generateKeypair();

  const { nonce } = auth.issueChallenge();

  // Bob cannot impersonate Alice by passing Alice's pubkey with Bob's signature
  const spoofed = auth.createSession({
    pubkey: alice.publicKey,
    nonce,
    sig: signMessage(`entmoot-viewer-auth|${nonce}|${alice.publicKey}`, bob.privateKey)
  });
  assert.equal(spoofed.ok, false);

  // Fresh challenge signed by Alice succeeds
  const ch2 = auth.issueChallenge();
  const ok = auth.createSession({
    pubkey: alice.publicKey,
    nonce: ch2.nonce,
    sig: signMessage(`entmoot-viewer-auth|${ch2.nonce}|${alice.publicKey}`, alice.privateKey)
  });
  assert.equal(ok.ok, true);
  assert.equal(auth.verifyBearerHeader(`Bearer ${ok.token}`), alice.publicKey);
  assert.equal(auth.verifyBearerHeader(`Bearer ${ok.token}tamper`), null);
  assert.equal(auth.verifyBearerHeader(''), null);
});

test('database: exportSyncBatch streams signed envelopes for new VPS swarm catch-up', () => {
  const db = new EntmootDatabase(':memory:');
  const alice = generateKeypair();
  db.applyTreeUpsert(
    signedEnvelope(
      'tree_upsert',
      {
        v: 1,
        tree_id: '0194f1c2-9999-7000-8000-000000000001',
        rev: 1,
        prev_sig: null,
        list_id: 'public',
        author_pubkey: alice.publicKey,
        ts: 1765148400000,
        visibility: 'public',
        payload: { lat: 37.77, lng: -122.42, name: 'Swarm Oak' }
      },
      alice.privateKey
    ),
    'tx_sig_swarm_1'
  );
  const batch = db.exportSyncBatch({ since: 0 });
  assert.equal(batch.tree_revisions.length, 1);
  assert.equal(batch.tree_revisions[0].envelope.data.payload.name, 'Swarm Oak');
  assert.ok(batch.cursor > 0);
  db.close();
});
