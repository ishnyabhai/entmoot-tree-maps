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

test('read/write separation: Club Pass holders can read while separate allowlisted editors write', () => {
  const db = new EntmootDatabase(':memory:');
  const owner = generateKeypair();
  const passReader = generateKeypair();
  const approvedEditor = generateKeypair();
  const listId = '0194f1c2-5555-7000-8000-000000000555';
  const nftId = buildFallbackNftId('rw-club', NFT_TYPE_LIST);

  db.upsertNftTracking({
    nft_id: nftId,
    nft_type: NFT_TYPE_LIST,
    creator_pubkey: owner.publicKey,
    owner_pubkey: passReader.publicKey,
    quantity: '1',
    deposit_nolan: '0'
  });

  const manifest = signedEnvelope(
    'list_upsert',
    {
      v: 1,
      list_id: listId,
      rev: 1,
      prev_sig: null,
      owner_pubkey: owner.publicKey,
      ts: 1765148400000,
      visibility: 'nft_gated',
      name: 'Arborist Field Notes',
      description: 'Pass holders can view; approved arborists can write',
      write_policy: { mode: 'allowlist', writers: [owner.publicKey, approvedEditor.publicKey] },
      nft_gate: { type: NFT_TYPE_LIST, creator: owner.publicKey, nft_id: nftId }
    },
    owner.privateKey
  );
  assert.equal(db.applyListUpsert(manifest).status, 'created');

  // Pass holder has read access (has_access=true) but NOT write access (can_write=false)
  const readerView = db.listPublicLists(passReader.publicKey).find((l) => l.list_id === listId);
  assert.equal(readerView.has_access, true);
  assert.equal(readerView.can_write, false);

  // Approved editor has write access (can_write=true)
  const editorView = db.listPublicLists(approvedEditor.publicKey).find((l) => l.list_id === listId);
  assert.equal(editorView.can_write, true);

  // Pass holder cannot write a tree; approved editor can
  const blocked = db.applyTreeUpsert(
    signedEnvelope(
      'tree_upsert',
      {
        v: 1,
        tree_id: '0194f1c2-5555-7000-8000-000000000001',
        rev: 1,
        prev_sig: null,
        list_id: listId,
        author_pubkey: passReader.publicKey,
        ts: 1765148410000,
        visibility: 'nft_gated',
        payload: { lat: 37.76, lng: -122.45, name: 'Unauthorized Club Tree' }
      },
      passReader.privateKey
    )
  );
  assert.equal(blocked.ok, false);

  const allowed = db.applyTreeUpsert(
    signedEnvelope(
      'tree_upsert',
      {
        v: 1,
        tree_id: '0194f1c2-5555-7000-8000-000000000002',
        rev: 1,
        prev_sig: null,
        list_id: listId,
        author_pubkey: approvedEditor.publicKey,
        ts: 1765148420000,
        visibility: 'nft_gated',
        payload: { lat: 37.76, lng: -122.45, name: 'Arborist Approved Tree' }
      },
      approvedEditor.privateKey
    )
  );
  assert.equal(allowed.status, 'created');
  db.close();
});

test('read/write separation: revoked private member loses edit rights, and public layer supports open writes', () => {
  const db = new EntmootDatabase(':memory:');
  const owner = generateKeypair();
  const alice = generateKeypair();
  const bob = generateKeypair();

  // 1. Private list where Alice starts as editor, adds a tree, then is demoted to reader
  const privId = '0194f1c2-6666-7000-8000-000000000666';
  const m1 = signedEnvelope(
    'list_upsert',
    {
      v: 1,
      list_id: privId,
      rev: 1,
      prev_sig: null,
      owner_pubkey: owner.publicKey,
      ts: 1765148400000,
      visibility: 'private_e2e',
      name: 'Private Orchard',
      description: null,
      write_policy: { mode: 'allowlist', writers: [] },
      key_epoch: 1,
      members: [
        { pubkey: owner.publicKey, role: 'owner', wrapped_key: 'b3duZXI=', iv: 'MTIzNDU2Nzg5MDEy' },
        { pubkey: alice.publicKey, role: 'editor', wrapped_key: 'YWxpY2U=', iv: 'MTIzNDU2Nzg5MDEy' }
      ]
    },
    owner.privateKey
  );
  assert.equal(db.applyListUpsert(m1).status, 'created');
  assert.equal(db.listPublicLists(alice.publicKey).find((l) => l.list_id === privId).can_write, true);

  const encPayload = {
    alg: 'AES-256-GCM',
    key_epoch: 1,
    iv: 'MTIzNDU2Nzg5MDEy',
    ciphertext: 'ZW5jcnlwdGVkX3RyZWVfZGF0YQ=='
  };
  const t1 = signedEnvelope(
    'tree_upsert',
    {
      v: 1,
      tree_id: '0194f1c2-6666-7000-8000-000000000001',
      rev: 1,
      prev_sig: null,
      list_id: privId,
      author_pubkey: alice.publicKey,
      ts: 1765148410000,
      visibility: 'private_e2e',
      payload: encPayload
    },
    alice.privateKey
  );
  assert.equal(db.applyTreeUpsert(t1).status, 'created');

  // Demote Alice to read-only (no key rotation required)
  const m2 = signedEnvelope(
    'list_upsert',
    {
      v: 1,
      list_id: privId,
      rev: 2,
      prev_sig: m1.sig,
      owner_pubkey: owner.publicKey,
      ts: 1765148420000,
      visibility: 'private_e2e',
      name: 'Private Orchard',
      description: null,
      write_policy: { mode: 'allowlist', writers: [] },
      key_epoch: 1,
      members: [
        { pubkey: owner.publicKey, role: 'owner', wrapped_key: 'b3duZXI=', iv: 'MTIzNDU2Nzg5MDEy' },
        { pubkey: alice.publicKey, role: 'reader', wrapped_key: 'YWxpY2U=', iv: 'MTIzNDU2Nzg5MDEy' }
      ]
    },
    owner.privateKey
  );
  assert.equal(db.applyListUpsert(m2).status, 'updated');
  assert.equal(db.listPublicLists(alice.publicKey).find((l) => l.list_id === privId).can_write, false);

  // Alice can no longer edit even her own earlier tree after demotion
  const t2 = signedEnvelope(
    'tree_upsert',
    {
      v: 1,
      tree_id: '0194f1c2-6666-7000-8000-000000000001',
      rev: 2,
      prev_sig: t1.sig,
      list_id: privId,
      author_pubkey: alice.publicKey,
      ts: 1765148430000,
      visibility: 'private_e2e',
      payload: encPayload
    },
    alice.privateKey
  );
  assert.equal(db.applyTreeUpsert(t2).ok, false);

  // 2. Custom public layer with write_policy.mode = 'open' allows anyone to add, but not overwrite others
  const openListId = '0194f1c2-7777-7000-8000-000000000777';
  const openManifest = signedEnvelope(
    'list_upsert',
    {
      v: 1,
      list_id: openListId,
      rev: 1,
      prev_sig: null,
      owner_pubkey: owner.publicKey,
      ts: 1765148440000,
      visibility: 'curated',
      name: 'Community Fruit Trees',
      description: 'Everyone can read and contribute',
      write_policy: { mode: 'open', writers: [] }
    },
    owner.privateKey
  );
  assert.equal(db.applyListUpsert(openManifest).status, 'created');
  assert.equal(db.listPublicLists(bob.publicKey).find((l) => l.list_id === openListId).can_write, true);

  const bobTree = signedEnvelope(
    'tree_upsert',
    {
      v: 1,
      tree_id: '0194f1c2-7777-7000-8000-000000000001',
      rev: 1,
      prev_sig: null,
      list_id: openListId,
      author_pubkey: bob.publicKey,
      ts: 1765148450000,
      visibility: 'curated',
      payload: { lat: 37.75, lng: -122.44, name: 'Public Plum Tree' }
    },
    bob.privateKey
  );
  assert.equal(db.applyTreeUpsert(bobTree).status, 'created');

  // Alice cannot hijack Bob's tree on an open public layer
  const hijack = signedEnvelope(
    'tree_upsert',
    {
      v: 1,
      tree_id: '0194f1c2-7777-7000-8000-000000000001',
      rev: 2,
      prev_sig: bobTree.sig,
      list_id: openListId,
      author_pubkey: alice.publicKey,
      ts: 1765148460000,
      visibility: 'curated',
      payload: { lat: 37.75, lng: -122.44, name: 'Hijacked' }
    },
    alice.privateKey
  );
  assert.equal(db.applyTreeUpsert(hijack).ok, false);
  db.close();
});

test('sync-peer: hydrates verified lists, profiles, trees, and photos while rejecting forged envelopes', async () => {
  const { syncFromPeer } = require('../../../scripts/sync-peer.cjs');
  const srcDb = new EntmootDatabase(':memory:');
  const destDb = new EntmootDatabase(':memory:');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'entmoot-sync-test-'));
  const srcMedia = new MediaStore(path.join(tmpRoot, 'src'));
  const destMedia = new MediaStore(path.join(tmpRoot, 'dest'));

  try {
    const owner = generateKeypair();
    const attacker = generateKeypair();
    const listId = '0194f1c2-8888-7000-8000-000000000888';

    // Tiny valid 1x1 PNG
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex'
    );
    const photoHash = sha256Hex(pngBytes);
    assert.equal(srcMedia.put(pngBytes, photoHash).ok, true);

    assert.equal(
      srcDb.applyListUpsert(
        signedEnvelope(
          'list_upsert',
          {
            v: 1,
            list_id: listId,
            rev: 1,
            prev_sig: null,
            owner_pubkey: owner.publicKey,
            ts: 1765148400000,
            visibility: 'curated',
            name: 'Swarm Heritage Map',
            description: 'Synced across VPS nodes',
            write_policy: { mode: 'owner_only', writers: [] }
          },
          owner.privateKey
        )
      ).status,
      'created'
    );

    assert.equal(
      srcDb.applyTreeUpsert(
        signedEnvelope(
          'tree_upsert',
          {
            v: 1,
            tree_id: '0194f1c2-8888-7000-8000-000000000001',
            rev: 1,
            prev_sig: null,
            list_id: listId,
            author_pubkey: owner.publicKey,
            ts: 1765148410000,
            visibility: 'curated',
            payload: {
              lat: 37.77,
              lng: -122.43,
              name: 'Verified Swarm Sequoia',
              photos: [{ sha256: photoHash, thumb_sha256: photoHash, w: 1, h: 1, mime: 'image/png' }]
            }
          },
          owner.privateKey
        ),
        'tx_swarm_1'
      ).status,
      'created'
    );

    // Mock peer HTTP endpoint, injecting one forged tree signed by the wrong key
    const batch = srcDb.exportSyncBatch({ since: 0 });
    const forged = {
      envelope: {
        module: 'Entmoot',
        request: 'tree_upsert',
        data: {
          v: 1,
          tree_id: '0194f1c2-8888-7000-8000-000000000099',
          rev: 1,
          prev_sig: null,
          list_id: 'public',
          author_pubkey: owner.publicKey,
          ts: 1765148420000,
          visibility: 'public',
          payload: { lat: 37.77, lng: -122.43, name: 'Forged Impersonator Tree' }
        },
        opt: { client: 'evil' },
        sig: signData({ forged: true }, attacker.privateKey),
        access_hash: null
      },
      tx_sig: 'tx_evil',
      indexed_at: Date.now()
    };

    const mockFetch = async (url) => {
      if (url.includes('/api/entmoot/sync')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            ...batch,
            tree_revisions: [...batch.tree_revisions, forged]
          })
        };
      }
      if (url.endsWith(`/api/entmoot/media/${photoHash}`)) {
        return { ok: true, status: 200, arrayBuffer: async () => pngBytes };
      }
      return { ok: false, status: 404 };
    };

    const stats = await syncFromPeer({
      peerUrl: 'https://seed.entmoot.test',
      db: destDb,
      mediaStore: destMedia,
      fetchImpl: mockFetch
    });

    assert.equal(stats.listsApplied, 1);
    assert.equal(stats.revisionsApplied, 1);
    assert.equal(stats.rejected, 1);
    assert.equal(stats.mediaDownloaded, 1);
    assert.ok(destDb.getListById(listId));
    assert.equal(destDb.getTreeById('0194f1c2-8888-7000-8000-000000000001').name, 'Verified Swarm Sequoia');
    assert.equal(destDb.getTreeById('0194f1c2-8888-7000-8000-000000000099'), null);
    assert.ok(destMedia.locate(photoHash));
  } finally {
    srcDb.close();
    destDb.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('mainchain confirmation: upgrades optimistic revision with Saito block height on onConfirmation', () => {
  const db = new EntmootDatabase(':memory:');
  const author = generateKeypair();
  const treeId = '0194f1c2-aaaa-7000-8000-000000000001';
  const env = signedEnvelope(
    'tree_upsert',
    {
      v: 1,
      tree_id: treeId,
      rev: 1,
      prev_sig: null,
      list_id: 'public',
      author_pubkey: author.publicKey,
      ts: 1765148400000,
      visibility: 'public',
      payload: { lat: 37.76, lng: -122.44, name: 'Mainchain Redwood' }
    },
    author.privateKey
  );

  // 1. Optimistic local insert on POST /tx (before block confirmation)
  const optimistic = db.applyTreeUpsert(env, 'saito_tx_sig_1', null);
  assert.equal(optimistic.status, 'created');
  assert.equal(db.getTreeById(treeId).revisions[0].confirmed_block, null);

  // 2. Same TX arrives via onConfirmation(blk, tx, 0) from Saito mainchain
  const confirmed = db.applyTreeUpsert(env, 'saito_tx_sig_1', 42001);
  assert.equal(confirmed.status, 'duplicate');
  assert.equal(db.getTreeById(treeId).revisions[0].confirmed_block, 42001);
  db.close();
});

test('multi-holder Split NFT: granting a Club pass seat keeps owner access and adds recipient', () => {
  const db = new EntmootDatabase(':memory:');
  const owner = generateKeypair();
  const alice = generateKeypair();
  const bob = generateKeypair();
  const nftId = buildFallbackNftId('multi-holder', NFT_TYPE_LIST);

  db.upsertNftTracking({
    nft_id: nftId,
    nft_type: NFT_TYPE_LIST,
    creator_pubkey: owner.publicKey,
    owner_pubkey: owner.publicKey,
    quantity: '25',
    deposit_nolan: '0'
  });
  db.upsertNftTracking({
    nft_id: nftId,
    nft_type: NFT_TYPE_LIST,
    creator_pubkey: owner.publicKey,
    owner_pubkey: alice.publicKey,
    quantity: '1',
    deposit_nolan: '0'
  });
  db.upsertNftTracking({
    nft_id: nftId,
    nft_type: NFT_TYPE_LIST,
    creator_pubkey: owner.publicKey,
    owner_pubkey: bob.publicKey,
    quantity: '1',
    deposit_nolan: '0'
  });

  // All three simultaneously hold the same Club Split NFT
  assert.equal(
    db.doesPubkeyHoldMatchingNft({ ownerPubkey: owner.publicKey, nftType: NFT_TYPE_LIST, nftId }),
    true
  );
  assert.equal(
    db.doesPubkeyHoldMatchingNft({ ownerPubkey: alice.publicKey, nftType: NFT_TYPE_LIST, nftId }),
    true
  );
  assert.equal(
    db.doesPubkeyHoldMatchingNft({ ownerPubkey: bob.publicKey, nftType: NFT_TYPE_LIST, nftId }),
    true
  );
  assert.equal(db.listNftHolders(nftId).length, 3);
  db.close();
});
