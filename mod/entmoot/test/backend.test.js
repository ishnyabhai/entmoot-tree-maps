'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { generateKeypair, signData, verifyCanonical, sha256Hex } = require('../lib/crypto');
const { validateEnvelope } = require('../lib/schema');
const EntmootDatabase = require('../lib/database');
const PowGate = require('../lib/pow');
const { MediaStore } = require('../lib/media');

function makeSignedEnvelope(request, data, privateKey, accessHash = null) {
  const sig = signData(data, privateKey);
  const envelope = {
    module: 'Entmoot',
    request,
    data,
    opt: { client: 'test-v1' },
    sig,
    access_hash: accessHash
  };
  const v = validateEnvelope(envelope);
  assert.equal(v.ok, true, `expected valid envelope, got: ${v.error}`);
  assert.equal(verifyCanonical(v.canonicalString, envelope.sig, v.signerPubkey), true);
  return envelope;
}

test('crypto: generates 44-char Saito pubkey and verifies canonical signatures', () => {
  const alice = generateKeypair();
  const bob = generateKeypair();
  assert.equal(alice.publicKey.length, 44);
  assert.equal(bob.publicKey.length, 44);

  const data = { v: 1, b: 2, a: 'oak' };
  const sig = signData(data, alice.privateKey);
  assert.equal(sig.length, 128);
  assert.equal(verifyCanonical('{"a":"oak","b":2,"v":1}', sig, alice.publicKey), true);
  assert.equal(verifyCanonical('{"a":"pine","b":2,"v":1}', sig, alice.publicKey), false);
  assert.equal(verifyCanonical('{"a":"oak","b":2,"v":1}', sig, bob.publicKey), false);
});

test('database: spatial R*Tree bbox, FTS5 search, sorting by author/name/species, and filters', () => {
  const db = new EntmootDatabase(':memory:');
  const alice = generateKeypair();
  const bob = generateKeypair();

  const nftAlice = '1'.repeat(34) + Buffer.from('entmoot-handle\0\0').toString('hex');
  const nftBob = '2'.repeat(34) + Buffer.from('entmoot-handle\0\0').toString('hex');

  // Claim profiles for alice & bob
  const profAlice = makeSignedEnvelope(
    'profile_update',
    {
      v: 1,
      nft_id: nftAlice,
      rev: 1,
      prev_sig: null,
      author_pubkey: alice.publicKey,
      ts: 1765148400000,
      handle: 'arbor_alice',
      display_name: 'Alice',
      bio: null,
      avatar_sha256: null
    },
    alice.privateKey
  );
  const profBob = makeSignedEnvelope(
    'profile_update',
    {
      v: 1,
      nft_id: nftBob,
      rev: 1,
      prev_sig: null,
      author_pubkey: bob.publicKey,
      ts: 1765148401000,
      handle: 'botanist_bob',
      display_name: 'Bob',
      bio: null,
      avatar_sha256: null
    },
    bob.privateKey
  );
  assert.equal(db.applyProfileUpdate(profAlice).ok, true);
  assert.equal(db.applyProfileUpdate(profBob).ok, true);

  // Duplicate handle claim by bob's second NFT must fail (first-confirmed-wins)
  const nftBob2 = '3'.repeat(34) + Buffer.from('entmoot-handle\0\0').toString('hex');
  const dupHandle = makeSignedEnvelope(
    'profile_update',
    {
      v: 1,
      nft_id: nftBob2,
      rev: 1,
      prev_sig: null,
      author_pubkey: bob.publicKey,
      ts: 1765148402000,
      handle: 'arbor_alice',
      display_name: 'Squatter',
      bio: null,
      avatar_sha256: null
    },
    bob.privateKey
  );
  assert.equal(db.applyProfileUpdate(dupHandle).ok, false);

  // Add 3 trees across SF and NYC
  const treeSF1 = makeSignedEnvelope(
    'tree_upsert',
    {
      v: 1,
      tree_id: '0194f1c2-0001-7000-8000-000000000001',
      rev: 1,
      prev_sig: null,
      list_id: 'public',
      author_pubkey: bob.publicKey,
      ts: 1765148410000,
      visibility: 'public',
      payload: {
        lat: 37.7694,
        lng: -122.4862,
        name: 'Zulu Heritage Oak',
        species_common: 'Coast Live Oak',
        species_scientific: 'Quercus agrifolia',
        description: 'Huge twisted trunk in Golden Gate Park.',
        tags: ['heritage', 'shade']
      }
    },
    bob.privateKey
  );
  const treeSF2 = makeSignedEnvelope(
    'tree_upsert',
    {
      v: 1,
      tree_id: '0194f1c2-0002-7000-8000-000000000002',
      rev: 1,
      prev_sig: null,
      list_id: 'public',
      author_pubkey: alice.publicKey,
      ts: 1765148420000,
      visibility: 'public',
      payload: {
        lat: 37.771,
        lng: -122.482,
        name: 'Alpha Redwood',
        species_common: 'Coast Redwood',
        species_scientific: 'Sequoia sempervirens',
        description: 'Towering coastal giant.',
        tags: ['giant', 'evergreen']
      }
    },
    alice.privateKey
  );
  const treeNYC = makeSignedEnvelope(
    'tree_upsert',
    {
      v: 1,
      tree_id: '0194f1c2-0003-7000-8000-000000000003',
      rev: 1,
      prev_sig: null,
      list_id: 'public',
      author_pubkey: alice.publicKey,
      ts: 1765148430000,
      visibility: 'public',
      payload: {
        lat: 40.7829,
        lng: -73.9654,
        name: 'Central Park Elm',
        species_common: 'American Elm',
        species_scientific: 'Ulmus americana',
        description: 'Classic literary walk elm.',
        tags: ['historic']
      }
    },
    alice.privateKey
  );

  assert.equal(db.applyTreeUpsert(treeSF1).status, 'created');
  assert.equal(db.applyTreeUpsert(treeSF2).status, 'created');
  assert.equal(db.applyTreeUpsert(treeNYC).status, 'created');

  // R*Tree bbox query around SF should return only the 2 SF trees
  const sfOnly = db.queryTrees({ bbox: [-122.52, 37.75, -122.45, 37.79] });
  assert.equal(sfOnly.total, 2);

  // FTS5 prefix search by species, name, and author handle
  assert.equal(db.queryTrees({ q: 'querc' }).total, 1);
  assert.equal(db.queryTrees({ q: 'redwood' }).total, 1);
  assert.equal(db.queryTrees({ q: '@arbor_alice' }).total, 2);

  // Filter by author (@handle) and tag
  assert.equal(db.queryTrees({ author: '@botanist_bob' }).total, 1);
  assert.equal(db.queryTrees({ tag: 'heritage' }).total, 1);

  // Sort by author ascending -> arbor_alice first, botanist_bob last
  const byAuthor = db.queryTrees({ sort: 'author', order: 'asc' });
  assert.deepEqual(
    byAuthor.items.map((t) => t.author_handle),
    ['arbor_alice', 'arbor_alice', 'botanist_bob']
  );

  // Sort by name ascending -> Alpha Redwood, Central Park Elm, Zulu Heritage Oak
  const byName = db.queryTrees({ sort: 'name', order: 'asc' });
  assert.deepEqual(
    byName.items.map((t) => t.name),
    ['Alpha Redwood', 'Central Park Elm', 'Zulu Heritage Oak']
  );

  // Sort by species ascending -> Quercus, Sequoia, Ulmus
  const bySpecies = db.queryTrees({ sort: 'species', order: 'asc' });
  assert.deepEqual(
    bySpecies.items.map((t) => t.species_scientific),
    ['Quercus agrifolia', 'Sequoia sempervirens', 'Ulmus americana']
  );

  db.close();
});

test('database: revision chain integrity, unauthorized edit rejection, soft delete, and Modtools', () => {
  const db = new EntmootDatabase(':memory:');
  const alice = generateKeypair();
  const bob = generateKeypair();
  const treeId = '0194f1c2-0010-7000-8000-000000000010';

  const rev1 = makeSignedEnvelope(
    'tree_upsert',
    {
      v: 1,
      tree_id: treeId,
      rev: 1,
      prev_sig: null,
      list_id: 'public',
      author_pubkey: alice.publicKey,
      ts: 1765148500000,
      visibility: 'public',
      payload: { lat: 37.77, lng: -122.48, name: 'Oak v1' }
    },
    alice.privateKey
  );
  assert.equal(db.applyTreeUpsert(rev1).status, 'created');
  // Idempotent duplicate replay
  assert.equal(db.applyTreeUpsert(rev1).status, 'duplicate');

  // Bob cannot edit Alice's public tree
  const bobEdit = makeSignedEnvelope(
    'tree_upsert',
    {
      v: 1,
      tree_id: treeId,
      rev: 2,
      prev_sig: rev1.sig,
      list_id: 'public',
      author_pubkey: bob.publicKey,
      ts: 1765148510000,
      visibility: 'public',
      payload: { lat: 37.77, lng: -122.48, name: 'Hijacked' }
    },
    bob.privateKey
  );
  assert.equal(db.applyTreeUpsert(bobEdit).ok, false);

  // Alice's valid edit rev 2 succeeds
  const rev2 = makeSignedEnvelope(
    'tree_upsert',
    {
      v: 1,
      tree_id: treeId,
      rev: 2,
      prev_sig: rev1.sig,
      list_id: 'public',
      author_pubkey: alice.publicKey,
      ts: 1765148520000,
      visibility: 'public',
      payload: { lat: 37.7701, lng: -122.4801, name: 'Oak v2' }
    },
    alice.privateKey
  );
  assert.equal(db.applyTreeUpsert(rev2).status, 'updated');

  // Stale prev_sig is rejected
  const stale = makeSignedEnvelope(
    'tree_upsert',
    {
      v: 1,
      tree_id: treeId,
      rev: 3,
      prev_sig: rev1.sig,
      list_id: 'public',
      author_pubkey: alice.publicKey,
      ts: 1765148530000,
      visibility: 'public',
      payload: { lat: 37.77, lng: -122.48, name: 'Stale' }
    },
    alice.privateKey
  );
  assert.equal(db.applyTreeUpsert(stale).ok, false);

  // Modtools hide removes from queries; unhide restores
  db.setModHidden({ targetType: 'tree', targetId: treeId, hidden: true, reason: 'spam test' });
  assert.equal(db.queryTrees({ q: 'Oak' }).total, 0);
  db.setModHidden({ targetType: 'tree', targetId: treeId, hidden: false, reason: 'restored' });
  assert.equal(db.queryTrees({ q: 'Oak' }).total, 1);

  // Soft delete rev 3 hides from map/search but keeps revision history
  const delRev3 = makeSignedEnvelope(
    'tree_delete',
    {
      v: 1,
      tree_id: treeId,
      rev: 3,
      prev_sig: rev2.sig,
      list_id: 'public',
      author_pubkey: alice.publicKey,
      ts: 1765148540000,
      reason: 'fallen'
    },
    alice.privateKey
  );
  assert.equal(db.applyTreeDelete(delRev3).status, 'deleted');
  assert.equal(db.queryTrees({ bbox: [-123, 37, -122, 38] }).total, 0);
  const full = db.getTreeById(treeId);
  assert.equal(full.deleted, true);
  assert.equal(full.revisions.length, 3);

  db.close();
});

test('database: Tier 2 private_e2e lists keep coordinates NULL and out of public indexes', () => {
  const db = new EntmootDatabase(':memory:');
  const alice = generateKeypair();
  const listId = '0194f1c2-9910-7c11-88aa-1234567890ab';

  const listEnv = makeSignedEnvelope(
    'list_upsert',
    {
      v: 1,
      list_id: listId,
      rev: 1,
      prev_sig: null,
      owner_pubkey: alice.publicKey,
      ts: 1765148600000,
      visibility: 'private_e2e',
      name: 'Secret Persimmon Grove',
      description: null,
      write_policy: { mode: 'owner_only', writers: [] },
      key_epoch: 1,
      members: [
        {
          pubkey: alice.publicKey,
          role: 'owner',
          wrapped_key: 'd3JhcHBlZF9rZXlfYnl0ZXM=',
          iv: 'MTIzNDU2Nzg5MDEy'
        }
      ]
    },
    alice.privateKey
  );
  assert.equal(db.applyListUpsert(listEnv).status, 'created');

  const privateTree = makeSignedEnvelope(
    'tree_upsert',
    {
      v: 1,
      tree_id: '0194f1c2-0020-7000-8000-000000000020',
      rev: 1,
      prev_sig: null,
      list_id: listId,
      author_pubkey: alice.publicKey,
      ts: 1765148610000,
      visibility: 'private_e2e',
      payload: {
        alg: 'AES-256-GCM',
        key_epoch: 1,
        iv: 'MTIzNDU2Nzg5MDEy',
        ciphertext: 'ZW5jcnlwdGVkX2Nvb3Jkc19hbmRfZGF0YQ=='
      }
    },
    alice.privateKey
  );
  assert.equal(db.applyTreeUpsert(privateTree).status, 'created');

  // Must NOT appear in public list or list='all' or R*Tree
  assert.equal(db.queryTrees({ list: 'public' }).total, 0);
  assert.equal(db.queryTrees({ list: 'all' }).total, 0);
  // Fetching strictly by list_id returns opaque ciphertext with lat/lng === null
  const byList = db.queryTrees({ list: listId });
  assert.equal(byList.total, 1);
  assert.equal(byList.items[0].lat, null);
  assert.equal(byList.items[0].lng, null);
  assert.equal(byList.items[0].payload.alg, 'AES-256-GCM');

  db.close();
});

test('pow: issues ALTCHA-compatible challenges, verifies once, and blocks replays', () => {
  const gate = new PowGate({ defaultMaxNumber: 2000, maxPerPubkeyPerWindow: 2 });
  const challenge = gate.createChallenge();
  const payload = PowGate.solveChallenge(challenge);

  assert.equal(gate.verifySolution(payload).ok, true);
  // Replay must fail
  assert.equal(gate.verifySolution(payload).ok, false);

  // Per-pubkey rate limit
  assert.equal(gate.checkRateLimit('pk1').ok, true);
  assert.equal(gate.checkRateLimit('pk1').ok, true);
  assert.equal(gate.checkRateLimit('pk1').ok, false);
});

test('media: validates magic bytes, enforces SHA-256 digest, and deduplicates on disk', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'entmoot-media-'));
  try {
    const store = new MediaStore(tmpDir);
    // Minimal valid WebP RIFF header
    const fakeWebp = Buffer.concat([Buffer.from('RIFF\x10\x00\x00\x00WEBP'), Buffer.from('VP8 0123456789')]);
    const expectedHash = sha256Hex(fakeWebp);

    const badMime = store.put(Buffer.from('not an image at all'));
    assert.equal(badMime.ok, false);

    const badHash = store.put(fakeWebp, '0'.repeat(64));
    assert.equal(badHash.ok, false);

    const ok = store.put(fakeWebp, expectedHash);
    assert.equal(ok.ok, true);
    assert.equal(ok.mime, 'image/webp');
    assert.equal(ok.sha256, expectedHash);

    const found = store.locate(expectedHash);
    assert.ok(found);
    assert.equal(found.mime, 'image/webp');
    assert.equal(fs.readFileSync(found.filePath).equals(fakeWebp), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
