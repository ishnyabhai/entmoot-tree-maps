#!/usr/bin/env node
'use strict';

/**
 * End-to-end live sanity test against a real single-module headless Saito node.
 * Verifies:
 *   1. Headless boot (Entmoot-only, low RSS)
 *   2. Media upload (magic bytes + SHA-256 verification) & immutable streaming
 *   3. ALTCHA PoW challenge/solve + replay rejection
 *   4. Signed canonical tree_upsert -> Saito L1 broadcast -> R*Tree bbox GeoJSON & FTS5 search
 *   5. Live SSE push delivery on edit (rev 2)
 *   6. Unauthorized edit rejection (409)
 *   7. Signed soft-delete (rev 3) removing from map/search while keeping 3-rev audit trail
 */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { generateKeypair, signData, signMessage, sha256Hex } = require('../mod/entmoot/lib/crypto');
const PowGate = require('../mod/entmoot/lib/pow');

const ROOT_DIR = path.resolve(__dirname, '..');
const SAITO_NODE_DIR = path.join(ROOT_DIR, 'saito', 'node');
const BASE_URL = 'http://127.0.0.1:12101/api/entmoot';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Non-JSON response (${res.status}) from ${url}: ${text.slice(0, 200)}`);
  }
  return { status: res.status, headers: res.headers, json };
}

async function solveFreshPow() {
  const { status, json } = await fetchJson(`${BASE_URL}/challenge`);
  assert.equal(status, 200);
  return PowGate.solveChallenge(json);
}

function openSseListener() {
  const events = [];
  const req = http.get(`${BASE_URL}/events?list=public`, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      const frames = buf.split('\n\n');
      buf = frames.pop() || '';
      for (const frame of frames) {
        const lines = frame.split('\n');
        let ev = null;
        let data = null;
        for (const line of lines) {
          if (line.startsWith('event: ')) ev = line.slice(7).trim();
          if (line.startsWith('data: ')) data = line.slice(6).trim();
        }
        if (ev && data) {
          events.push({ event: ev, data: JSON.parse(data) });
        }
      }
    });
  });
  req.on('error', () => {});
  return {
    events,
    close: () => req.destroy()
  };
}

async function main() {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'entmoot-e2e-'));
  const adminKey = generateKeypair();
  let logBuf = '';

  const server = spawn(
    'npx',
    ['ts-node', '-T', '--files', '--project', 'config/build/tsconfig.json', './scripts/start.ts'],
    {
      cwd: SAITO_NODE_DIR,
      env: {
        ...process.env,
        NODE_OPTIONS: '--max-old-space-size=512',
        ENTMOOT_DATA_DIR: tmpDataDir,
        ENTMOOT_POW_DIFFICULTY: '2000',
        ENTMOOT_ADMIN_PUBKEYS: adminKey.publicKey,
        ENTMOOT_ADMIN_LOCALHOST_ONLY: '1'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );

  server.stdout.on('data', (d) => {
    logBuf += d.toString();
  });
  server.stderr.on('data', (d) => {
    logBuf += d.toString();
  });

  const cleanup = () => {
    if (!server.killed) {
      server.kill('SIGTERM');
    }
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  };

  try {
    // 1. Wait for headless health check
    let health = null;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetchJson(`${BASE_URL}/health`);
        if (res.status === 200 && res.json.ok) {
          health = res.json;
          break;
        }
      } catch {
        // still booting
      }
      await sleep(500);
    }
    assert.ok(health, `Server failed to boot. Log:\n${logBuf.slice(-1500)}`);
    console.log(`1) Boot OK: node=${health.nodePublicKey} rss=${health.rssMb}MB`);

    // 2. Upload compressed WebP photo & verify SHA-256 + immutable retrieval
    const photoBytes = Buffer.concat([
      Buffer.from('RIFF\x14\x00\x00\x00WEBP'),
      Buffer.from('VP8 entmoot-test-photo')
    ]);
    const photoSha = sha256Hex(photoBytes);
    const uploadRes = await fetchJson(`${BASE_URL}/media`, {
      method: 'POST',
      headers: {
        'Content-Type': 'image/webp',
        'X-Content-Sha256': photoSha
      },
      body: photoBytes
    });
    assert.equal(uploadRes.status, 201);
    assert.equal(uploadRes.json.sha256, photoSha);

    const getMedia = await fetch(`${BASE_URL}/media/${photoSha}`);
    assert.equal(getMedia.status, 200);
    assert.match(getMedia.headers.get('cache-control') || '', /immutable/);
    const fetchedBuf = Buffer.from(await getMedia.arrayBuffer());
    assert.equal(fetchedBuf.equals(photoBytes), true);
    console.log(`2) Media OK: sha256=${photoSha.slice(0, 16)}... (${photoBytes.length} bytes)`);

    // 3. Submit signed tree_upsert (rev 1) with ALTCHA PoW
    const alice = generateKeypair();
    const bob = generateKeypair();
    const treeId = '0194f1c2-e2e0-7000-8000-000000000001';

    const rev1Data = {
      v: 1,
      tree_id: treeId,
      rev: 1,
      prev_sig: null,
      list_id: 'public',
      author_pubkey: alice.publicKey,
      ts: Date.now(),
      visibility: 'public',
      payload: {
        lat: 37.76942,
        lng: -122.48621,
        gps_accuracy_m: 4.5,
        name: 'Golden Gate Grandmother Oak',
        species_common: 'Coast Live Oak',
        species_scientific: 'Quercus agrifolia',
        description: 'Sprawling old oak by the west trailhead.',
        attrs: { dbh_cm: 145, health: 'good' },
        photos: [
          {
            sha256: photoSha,
            thumb_sha256: photoSha,
            w: 1280,
            h: 960,
            mime: 'image/webp'
          }
        ],
        tags: ['heritage', 'shade']
      }
    };
    const rev1Envelope = {
      module: 'Entmoot',
      request: 'tree_upsert',
      data: rev1Data,
      opt: { client: 'e2e-v1' },
      sig: signData(rev1Data, alice.privateKey),
      access_hash: null
    };

    const pow1 = await solveFreshPow();
    const post1 = await fetchJson(`${BASE_URL}/tx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ envelope: rev1Envelope, pow: pow1 })
    });
    assert.equal(post1.status, 201, JSON.stringify(post1.json));
    assert.equal(post1.json.status, 'created');
    assert.ok(post1.json.tx_sig, 'expected real Saito L1 tx_sig');

    // Replay same PoW must be rejected with 400
    const replay = await fetchJson(`${BASE_URL}/tx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ envelope: rev1Envelope, pow: pow1 })
    });
    assert.equal(replay.status, 400);
    console.log(`3) L1 tree_upsert rev=1 OK: tx_sig=${post1.json.tx_sig.slice(0, 16)}... (PoW replay blocked)`);

    // 4. Verify R*Tree GeoJSON bbox + FTS5 search + sorting
    const bboxRes = await fetchJson(`${BASE_URL}/trees?bbox=-122.52,37.75,-122.45,37.79`);
    assert.equal(bboxRes.status, 200);
    assert.equal(bboxRes.json.type, 'FeatureCollection');
    assert.equal(bboxRes.json.features.length, 1);
    assert.equal(bboxRes.json.features[0].properties.name, 'Golden Gate Grandmother Oak');

    const ftsRes = await fetchJson(`${BASE_URL}/trees?q=querc&sort=name&order=asc`);
    assert.equal(ftsRes.status, 200);
    assert.equal(ftsRes.json.total, 1);

    const speciesRes = await fetchJson(`${BASE_URL}/species?q=oak`);
    assert.equal(speciesRes.status, 200);
    assert.equal(speciesRes.json.items.length, 1);
    assert.equal(speciesRes.json.items[0].species_common, 'Coast Live Oak');
    console.log('4) R*Tree GeoJSON bbox, FTS5 search & crowdsourced species autocomplete OK');

    // 4b. Pattern 1 Username NFT claim + rev 1 & rev 2 zero-fee handle rename
    const claimObj = { v: 1, author_pubkey: alice.publicKey, handle: 'treebeard', ts: Date.now() };
    const claimRes = await fetchJson(`${BASE_URL}/username/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        claim: claimObj,
        sig: signData(claimObj, alice.privateKey),
        pow: await solveFreshPow()
      })
    });
    assert.equal(claimRes.status, 201, JSON.stringify(claimRes.json));
    const nftId = claimRes.json.nft_id;
    assert.equal(nftId.length, 66);

    const profRev1Data = {
      v: 1,
      nft_id: nftId,
      rev: 1,
      prev_sig: null,
      author_pubkey: alice.publicKey,
      ts: Date.now(),
      handle: 'treebeard',
      display_name: 'Treebeard',
      bio: 'Old-growth mapper',
      avatar_sha256: null
    };
    const profRev1Sig = signData(profRev1Data, alice.privateKey);
    const profPost1 = await fetchJson(`${BASE_URL}/tx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        envelope: {
          module: 'Entmoot',
          request: 'profile_update',
          data: profRev1Data,
          sig: profRev1Sig,
          access_hash: null
        },
        pow: await solveFreshPow()
      })
    });
    assert.equal(profPost1.status, 201, JSON.stringify(profPost1.json));

    const profLookup = await fetchJson(`${BASE_URL}/profile/@treebeard`);
    assert.equal(profLookup.status, 200);
    assert.equal(profLookup.json.profile.nft_id, nftId);

    // Zero-fee edit rev 2 -> rename to @fangorn
    const profRev2Data = {
      ...profRev1Data,
      rev: 2,
      prev_sig: profRev1Sig,
      ts: Date.now(),
      handle: 'fangorn'
    };
    const profPost2 = await fetchJson(`${BASE_URL}/tx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        envelope: {
          module: 'Entmoot',
          request: 'profile_update',
          data: profRev2Data,
          sig: signData(profRev2Data, alice.privateKey),
          access_hash: null
        },
        pow: await solveFreshPow()
      })
    });
    assert.equal(profPost2.status, 201);
    assert.equal((await fetchJson(`${BASE_URL}/profile/@fangorn`)).status, 200);
    console.log('4b) Username NFT claim + zero-fee handle rename (@treebeard -> @fangorn) OK');

    // 4c. Admin pubkey challenge-response + overview + Modtools hide/unhide + signed mod list
    const ch = await fetchJson(`${BASE_URL}/admin/challenge`, { method: 'POST' });
    assert.equal(ch.status, 200);
    const adminSess = await fetchJson(`${BASE_URL}/admin/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pubkey: adminKey.publicKey,
        nonce: ch.json.nonce,
        sig: signMessage(`entmoot-admin-login|${ch.json.nonce}|${adminKey.publicKey}`, adminKey.privateKey)
      })
    });
    assert.equal(adminSess.status, 200);
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminSess.json.token}`
    };

    const ov = await fetchJson(`${BASE_URL}/admin/overview`, { headers: authHeaders });
    assert.equal(ov.status, 200);
    assert.equal(ov.json.stats.trees, 1);

    const modHide = await fetchJson(`${BASE_URL}/admin/moderate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ targetType: 'tree', targetId: treeId, hidden: true, reason: 'e2e' })
    });
    assert.equal(modHide.status, 200);
    assert.equal((await fetchJson(`${BASE_URL}/trees?q=querc`)).json.total, 0);

    const modList = await fetchJson(`${BASE_URL}/moderation-list`);
    assert.equal(modList.status, 200);
    assert.ok(modList.json.data.hidden_trees.includes(treeId));
    assert.ok(modList.json.sig);

    // Restore tree so rev=2 & rev=3 tests continue cleanly
    await fetchJson(`${BASE_URL}/admin/moderate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ targetType: 'tree', targetId: treeId, hidden: false, reason: 'restore' })
    });
    console.log('4c) Admin pubkey auth, overview, Modtools hide/restore & signed mod list OK');

    // 4d. Phase 3: Tier 3 Club pass mint + 403 non-holder check, plus Tier 2 encrypted media & list
    const clubListId = '0194f1c2-3333-7000-8000-000000000333';
    const mintObj = {
      list_id: clubListId,
      name: 'Coastal Guild',
      owner_pubkey: alice.publicKey,
      quantity: 25,
      ts: Date.now()
    };
    const mintRes = await fetchJson(`${BASE_URL}/lists/mint-pass`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mint: mintObj,
        sig: signData(mintObj, alice.privateKey),
        pow: await solveFreshPow()
      })
    });
    assert.equal(mintRes.status, 201, JSON.stringify(mintRes.json));
    assert.equal(mintRes.json.nft_id.length, 66);
    assert.equal(mintRes.json.access_hash.length, 64);

    const clubListData = {
      v: 1,
      list_id: clubListId,
      rev: 1,
      prev_sig: null,
      owner_pubkey: alice.publicKey,
      ts: Date.now(),
      visibility: 'nft_gated',
      name: 'Coastal Guild',
      description: 'Members only',
      write_policy: { mode: 'nft_holders', writers: [] },
      nft_gate: { type: 'entmoot-list', creator: mintRes.json.creator, nft_id: mintRes.json.nft_id }
    };
    const clubPost = await fetchJson(`${BASE_URL}/tx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        envelope: {
          module: 'Entmoot',
          request: 'list_upsert',
          data: clubListData,
          sig: signData(clubListData, alice.privateKey),
          access_hash: mintRes.json.access_hash
        },
        pow: await solveFreshPow()
      })
    });
    assert.equal(clubPost.status, 201);
    // Helper to get cryptographically signed viewer bearer headers
    async function viewerAuthHeaders(keypair) {
      const vc = await fetchJson(`${BASE_URL}/auth/challenge`, { method: 'POST' });
      assert.equal(vc.status, 200);
      const vs = await fetchJson(`${BASE_URL}/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pubkey: keypair.publicKey,
          nonce: vc.json.nonce,
          sig: signMessage(`entmoot-viewer-auth|${vc.json.nonce}|${keypair.publicKey}`, keypair.privateKey)
        })
      });
      assert.equal(vs.status, 200);
      return { Authorization: `Bearer ${vs.json.token}` };
    }

    const aliceViewerHeaders = await viewerAuthHeaders(alice);
    const bobViewerHeaders = await viewerAuthHeaders(bob);

    // Unauthenticated & Bob (no pass) get 403; Alice (verified signed owner/holder) gets 200
    assert.equal((await fetchJson(`${BASE_URL}/trees?list=${clubListId}`)).status, 403);
    assert.equal((await fetchJson(`${BASE_URL}/trees?list=${clubListId}`, { headers: bobViewerHeaders })).status, 403);
    assert.equal((await fetchJson(`${BASE_URL}/trees?list=${clubListId}`, { headers: aliceViewerHeaders })).status, 200);

    // Add a tree to the Club list and verify GET /trees/:id enforces signed viewer auth too
    const clubTreeId = '0194f1c2-3333-7000-8000-000000000334';
    const clubTreeData = {
      v: 1,
      tree_id: clubTreeId,
      rev: 1,
      prev_sig: null,
      list_id: clubListId,
      author_pubkey: alice.publicKey,
      ts: Date.now(),
      visibility: 'nft_gated',
      payload: { lat: 37.78, lng: -122.45, name: 'Guild Secret Pine' }
    };
    const clubTreePost = await fetchJson(`${BASE_URL}/tx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        envelope: {
          module: 'Entmoot',
          request: 'tree_upsert',
          data: clubTreeData,
          sig: signData(clubTreeData, alice.privateKey),
          access_hash: mintRes.json.access_hash
        },
        pow: await solveFreshPow()
      })
    });
    assert.equal(clubTreePost.status, 201);
    assert.equal((await fetchJson(`${BASE_URL}/trees/${clubTreeId}`, { headers: bobViewerHeaders })).status, 403);
    assert.equal((await fetchJson(`${BASE_URL}/trees/${clubTreeId}`, { headers: aliceViewerHeaders })).status, 200);

    // Grant a Club Pass seat to Bob -> BOTH Alice and Bob unlock 200 (multi-holder Split NFT)
    const grantObj = {
      list_id: clubListId,
      owner_pubkey: alice.publicKey,
      recipient_pubkey: bob.publicKey,
      quantity: 1,
      ts: Date.now()
    };
    const grantRes = await fetchJson(`${BASE_URL}/lists/grant-pass`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant: grantObj,
        sig: signData(grantObj, alice.privateKey),
        pow: await solveFreshPow()
      })
    });
    assert.equal(grantRes.status, 201, JSON.stringify(grantRes.json));
    assert.ok(grantRes.json.pass_holders.length >= 2);
    assert.equal((await fetchJson(`${BASE_URL}/trees/${clubTreeId}`, { headers: bobViewerHeaders })).status, 200);
    assert.equal((await fetchJson(`${BASE_URL}/trees/${clubTreeId}`, { headers: aliceViewerHeaders })).status, 200);

    // Verify swarm /sync endpoint AND live sync-peer.cjs hydration into a fresh SQLite DB + MediaStore
    const syncRes = await fetchJson(`${BASE_URL}/sync?since=0`);
    assert.equal(syncRes.status, 200);
    assert.ok(syncRes.json.tree_revisions.length >= 2);
    assert.ok(syncRes.json.lists.length >= 1);

    const { syncFromPeer } = require('./sync-peer.cjs');
    const EntmootDatabase = require('../mod/entmoot/lib/database');
    const { MediaStore } = require('../mod/entmoot/lib/media');
    const peerTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'entmoot-live-peer-'));
    try {
      const peerDb = new EntmootDatabase(path.join(peerTmp, 'peer.sqlite'));
      const peerMedia = new MediaStore(path.join(peerTmp, 'media'));
      const peerStats = await syncFromPeer({
        peerUrl: BASE_URL.replace(/\/api\/entmoot$/, ''),
        db: peerDb,
        mediaStore: peerMedia
      });
      assert.ok(peerStats.listsApplied >= 1);
      assert.ok(peerStats.revisionsApplied >= 2);
      assert.equal(peerStats.rejected, 0);
      assert.ok(peerDb.getTreeById(treeId));
      assert.ok(peerDb.getTreeById(clubTreeId));
      peerDb.close();
    } finally {
      fs.rmSync(peerTmp, { recursive: true, force: true });
    }
    console.log('4e) Club Pass grant-pass (multi-holder 200/200) & live sync-peer.cjs hydration OK');

    // Tier 2 encrypted photo upload & fetch
    const encBlob = Buffer.from('0123456789abcdef0123456789abcdef_e2e_encrypted_photo');
    const encSha = sha256Hex(encBlob);
    const encUp = await fetchJson(`${BASE_URL}/media/encrypted`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Content-Sha256': encSha },
      body: encBlob
    });
    assert.equal(encUp.status, 201);
    const encDown = await fetch(`${BASE_URL}/media/encrypted/${encSha}`);
    assert.equal(encDown.status, 200);
    assert.equal(Buffer.from(await encDown.arrayBuffer()).equals(encBlob), true);
    console.log('4d) Phase 3 Club Split NFT pass gating (403/200) & encrypted media OK');

    // 5. Open SSE stream, verify unauthorized edit gets 409, then apply Alice rev=2 and check SSE delivery
    const sse = openSseListener();
    await sleep(300);

    const bobBadEditData = {
      ...rev1Data,
      rev: 2,
      prev_sig: rev1Envelope.sig,
      author_pubkey: bob.publicKey,
      ts: Date.now()
    };
    const bobRes = await fetchJson(`${BASE_URL}/tx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        envelope: {
          module: 'Entmoot',
          request: 'tree_upsert',
          data: bobBadEditData,
          sig: signData(bobBadEditData, bob.privateKey),
          access_hash: null
        },
        pow: await solveFreshPow()
      })
    });
    assert.equal(bobRes.status, 409);

    const rev2Data = {
      ...rev1Data,
      rev: 2,
      prev_sig: rev1Envelope.sig,
      ts: Date.now(),
      payload: {
        ...rev1Data.payload,
        name: 'Grandmother Oak (Verified)'
      }
    };
    const rev2Envelope = {
      module: 'Entmoot',
      request: 'tree_upsert',
      data: rev2Data,
      sig: signData(rev2Data, alice.privateKey),
      access_hash: null
    };
    const post2 = await fetchJson(`${BASE_URL}/tx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ envelope: rev2Envelope, pow: await solveFreshPow() })
    });
    assert.equal(post2.status, 201);
    assert.equal(post2.json.status, 'updated');

    await sleep(250);
    sse.close();
    const upsertEvents = sse.events.filter((e) => e.event === 'tree_upsert');
    assert.equal(upsertEvents.length, 1);
    assert.equal(upsertEvents[0].data.rev, 2);
    console.log('5) Unauthorized edit blocked (409), Alice rev=2 applied, SSE event received');

    // 6. Soft delete rev=3 removes from bbox/search while keeping full 3-rev audit log
    const delData = {
      v: 1,
      tree_id: treeId,
      rev: 3,
      prev_sig: rev2Envelope.sig,
      list_id: 'public',
      author_pubkey: alice.publicKey,
      ts: Date.now(),
      reason: 'e2e cleanup'
    };
    const post3 = await fetchJson(`${BASE_URL}/tx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        envelope: {
          module: 'Entmoot',
          request: 'tree_delete',
          data: delData,
          sig: signData(delData, alice.privateKey),
          access_hash: null
        },
        pow: await solveFreshPow()
      })
    });
    assert.equal(post3.status, 201);
    assert.equal(post3.json.status, 'deleted');

    const afterDelBbox = await fetchJson(`${BASE_URL}/trees?bbox=-122.52,37.75,-122.45,37.79`);
    assert.equal(afterDelBbox.json.features.length, 0);

    const detail = await fetchJson(`${BASE_URL}/trees/${treeId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.tree.deleted, true);
    assert.equal(detail.json.tree.revisions.length, 3);
    console.log('6) Soft-delete rev=3 OK (removed from map, 3-rev audit trail preserved)');
    console.log('\nALL LIVE E2E SANITY CHECKS PASSED!');
  } finally {
    cleanup();
  }
}

main().catch((err) => {
  console.error('E2E FAILED:', err);
  process.exit(1);
});
