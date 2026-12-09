'use strict';

const fs = require('node:fs');
const { canonicalJson, normalizeHandle, validateEnvelope } = require('./schema');
const { verifyCanonical } = require('./crypto');
const { MAX_MEDIA_BYTES } = require('./media');
const { hasListPassAccess, mintListPassNft, mintUsernameNft } = require('./nft');
const { mountAdminRoutes } = require('./admin');

const RE_HANDLE = /^[a-z0-9][a-z0-9_-]{1,28}[a-z0-9]$/;
const RE_BASE58_PUBKEY = /^[1-9A-HJ-NP-Za-km-z]{44}$/;

function parseBbox(raw) {
  if (!raw) return null;
  const parts = String(raw).split(',').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    return { error: 'bbox must be 4 comma-separated numbers: minLng,minLat,maxLng,maxLat' };
  }
  const [minLng, minLat, maxLng, maxLat] = parts;
  if (minLng < -180 || maxLng > 180 || minLat < -90 || maxLat > 90 || minLng > maxLng || minLat > maxLat) {
    return { error: 'bbox coordinates out of valid geographic bounds' };
  }
  return { bbox: [minLng, minLat, maxLng, maxLat] };
}

function toGeoJson(result) {
  return {
    type: 'FeatureCollection',
    meta: {
      total: result.total,
      limit: result.limit,
      offset: result.offset
    },
    features: result.items
      .filter((item) => typeof item.lat === 'number' && typeof item.lng === 'number')
      .map((item) => ({
        type: 'Feature',
        id: item.tree_id,
        geometry: {
          type: 'Point',
          coordinates: [item.lng, item.lat]
        },
        properties: {
          tree_id: item.tree_id,
          list_id: item.list_id,
          visibility: item.visibility,
          rev: item.rev,
          tip_sig: item.tip_sig,
          name: item.name,
          species_common: item.species_common,
          species_scientific: item.species_scientific,
          description: item.description,
          author_pubkey: item.original_author,
          author_handle: item.author_handle,
          author_display_name: item.author_display_name,
          tags: item.payload?.tags || [],
          photos: item.payload?.photos || [],
          attrs: item.payload?.attrs || {},
          quantity:
            Number.isInteger(item.payload?.attrs?.quantity) && item.payload.attrs.quantity > 1
              ? item.payload.attrs.quantity
              : 1,
          created_at: item.created_at,
          updated_at: item.updated_at
        }
      }))
  };
}

function escapeCsvCell(val) {
  if (val === null || val === undefined) return '';
  let str = String(val);
  // Protect spreadsheets from formula injection without corrupting negative coordinates
  if (/^[=+@\t\r]/.test(str) || (/^-/.test(str) && !/^-\d+(\.\d+)?$/.test(str))) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

const CSV_HEADERS = [
  'tree_id',
  'name',
  'species_common',
  'species_scientific',
  'quantity',
  'lat',
  'lng',
  'gps_accuracy_m',
  'health',
  'fruiting',
  'dbh_cm',
  'height_m',
  'tags',
  'description',
  'author',
  'list_id',
  'visibility',
  'rev',
  'created_at',
  'updated_at',
  'photo_hashes'
];

function toCsv(items) {
  const rows = [CSV_HEADERS.join(',')];
  for (const t of items) {
    const payload = t.payload || {};
    const attrs = payload.attrs || {};
    const qty =
      Number.isInteger(attrs.quantity) && attrs.quantity > 1 ? attrs.quantity : 1;
    const author = t.author_handle ? `@${t.author_handle}` : t.original_author || '';
    const tags = Array.isArray(payload.tags) ? payload.tags.join('; ') : '';
    const photoHashes = Array.isArray(payload.photos)
      ? payload.photos.map((p) => p.sha256).filter(Boolean).join('; ')
      : '';
    const line = [
      t.tree_id,
      t.name || '',
      t.species_common || '',
      t.species_scientific || '',
      qty,
      t.lat != null ? t.lat : '',
      t.lng != null ? t.lng : '',
      payload.gps_accuracy_m != null ? payload.gps_accuracy_m : '',
      attrs.health || '',
      attrs.fruiting ? 'true' : '',
      attrs.dbh_cm != null ? attrs.dbh_cm : '',
      attrs.height_m != null ? attrs.height_m : '',
      tags,
      t.description || '',
      author,
      t.list_id || '',
      t.visibility || '',
      t.rev != null ? t.rev : '',
      t.created_at ? new Date(t.created_at).toISOString() : '',
      t.updated_at ? new Date(t.updated_at).toISOString() : '',
      photoHashes
    ].map(escapeCsvCell);
    rows.push(line.join(','));
  }
  return rows.join('\r\n') + '\r\n';
}

/**
 * Mount all Entmoot HTTP + SSE endpoints under /api/entmoot on Saito's Express app.
 */
function mountEntmootRoutes(mod, expressapp, express) {
  const router = express.Router();
  const jsonParser = express.json({ limit: '64kb' });
  const rawMediaParser = express.raw({
    type: ['image/webp', 'image/jpeg', 'image/png', 'application/octet-stream'],
    limit: `${MAX_MEDIA_BYTES}b`
  });

  // Health & operational stats
  router.get('/health', async (_req, res) => {
    try {
      const publicKey = await mod.app.wallet.getPublicKey();
      const mainchainPeers = await mod.getConnectedPeerCount();
      const mem = process.memoryUsage();
      res.json({
        ok: true,
        module: mod.name,
        schemaVersion: 1,
        nodePublicKey: publicKey,
        mainchainPeers,
        mainchainRequired: process.env.ENTMOOT_MAINCHAIN_REQUIRED === '1',
        stats: mod.db.getStats(),
        rssMb: Math.round(mem.rss / (1024 * 1024))
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ALTCHA-compatible PoW challenge endpoint
  router.get('/challenge', (req, res) => {
    const scope = String(req.query.scope || 'default');
    const maxNumber =
      scope === 'username'
        ? Math.max(mod.pow.defaultMaxNumber * 2, 10_000)
        : mod.pow.defaultMaxNumber;
    res.setHeader('Cache-Control', 'no-store');
    res.json(mod.pow.createChallenge({ maxNumber }));
  });

  // Signed viewer authentication (replaces spoofable ?viewer= query params)
  router.post('/auth/challenge', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, ...mod.viewerAuth.issueChallenge() });
  });

  router.post('/auth/session', jsonParser, (req, res) => {
    const { pubkey, nonce, sig } = req.body || {};
    const result = mod.viewerAuth.createSession({ pubkey, nonce, sig });
    if (!result.ok) {
      return res.status(result.status || 401).json({ ok: false, error: result.error });
    }
    return res.json(result);
  });

  // Swarm sync endpoint: streams signed envelopes so a new VPS can hydrate & re-verify locally
  router.get('/sync', (req, res) => {
    const since = req.query.since ? Number(req.query.since) : 0;
    const limit = req.query.limit ? Number(req.query.limit) : 500;
    res.json({
      ok: true,
      ...mod.db.exportSyncBatch({ since, limit })
    });
  });

  // Query trees: spatial bbox (R*Tree), FTS5 search, list/author/species/tag filters, sorting
  router.get('/trees', (req, res) => {
    const parsedBbox = parseBbox(req.query.bbox);
    if (parsedBbox && parsedBbox.error) {
      return res.status(400).json({ ok: false, error: parsedBbox.error });
    }

    const listId = req.query.list ? String(req.query.list) : 'public';
    const verifiedViewer = mod.viewerAuth.verifyBearerHeader(req.get('Authorization') || '');

    // Enforce Tier 3 Club / Pass-Gated read access & Tier 2 membership visibility via verified viewer token
    if (listId !== 'public' && listId !== 'all') {
      const list = mod.db.getListById(listId);
      if (!list) {
        return res.status(404).json({ ok: false, error: 'list not found' });
      }
      if (list.visibility === 'nft_gated' && !hasListPassAccess(mod.db, list, verifiedViewer)) {
        return res.status(403).json({
          ok: false,
          error: 'Pass required to unlock this Club list',
          list_visibility: 'nft_gated'
        });
      }
      if (list.visibility === 'private_e2e') {
        const isMember =
          verifiedViewer &&
          (list.owner_pubkey === verifiedViewer ||
            (Array.isArray(list.members) && list.members.some((m) => m.pubkey === verifiedViewer)));
        if (!isMember) {
          return res.status(403).json({
            ok: false,
            error: 'Invite required to access this Private list',
            list_visibility: 'private_e2e'
          });
        }
      }
    }

    const result = mod.db.queryTrees({
      bbox: parsedBbox ? parsedBbox.bbox : null,
      list: listId,
      author: req.query.author ? String(req.query.author) : null,
      species: req.query.species ? String(req.query.species) : null,
      tag: req.query.tag ? String(req.query.tag) : null,
      q: req.query.q ? String(req.query.q) : null,
      sort: req.query.sort ? String(req.query.sort) : 'newest',
      order: req.query.order ? String(req.query.order) : null,
      limit: req.query.limit ? Number(req.query.limit) : 200,
      offset: req.query.offset ? Number(req.query.offset) : 0
    });

    const format = String(req.query.format || (parsedBbox ? 'geojson' : 'json')).toLowerCase();
    if (format === 'geojson') {
      return res.json(toGeoJson(result));
    }
    if (format === 'csv') {
      const safeName = listId.replace(/[^a-z0-9_-]/gi, '').slice(0, 40) || 'trees';
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="entmoot-${safeName}.csv"`);
      return res.send(toCsv(result.items));
    }
    return res.json({ ok: true, ...result });
  });

  // Single tree detail + signed revision history (enforces list visibility gates)
  router.get('/trees/:id', (req, res) => {
    const tree = mod.db.getTreeById(String(req.params.id));
    if (!tree) {
      return res.status(404).json({ ok: false, error: 'tree not found' });
    }
    const verifiedViewer = mod.viewerAuth.verifyBearerHeader(req.get('Authorization') || '');
    if (tree.visibility === 'nft_gated') {
      const list = mod.db.getListById(tree.list_id);
      if (list && !hasListPassAccess(mod.db, list, verifiedViewer)) {
        return res.status(403).json({
          ok: false,
          error: 'Pass required to unlock this Club tree',
          list_visibility: 'nft_gated'
        });
      }
    } else if (tree.visibility === 'private_e2e') {
      const list = mod.db.getListById(tree.list_id);
      const isMember =
        list &&
        verifiedViewer &&
        (list.owner_pubkey === verifiedViewer ||
          (Array.isArray(list.members) && list.members.some((m) => m.pubkey === verifiedViewer)));
      if (!isMember) {
        return res.status(403).json({
          ok: false,
          error: 'Invite required to access this Private tree',
          list_visibility: 'private_e2e'
        });
      }
    }
    if (String(req.query.format || '').toLowerCase() === 'csv') {
      const safeId = String(tree.tree_id).replace(/[^a-z0-9_-]/gi, '').slice(0, 36);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="entmoot-tree-${safeId}.csv"`);
      return res.send(toCsv([tree]));
    }
    return res.json({ ok: true, tree });
  });

  // Crowdsourced species autocomplete from already-mapped trees
  router.get('/species', (req, res) => {
    const q = req.query.q ? String(req.query.q) : '';
    const limit = req.query.limit ? Number(req.query.limit) : 20;
    res.json({ ok: true, items: mod.db.getSpeciesSuggestions(q, limit) });
  });

  // Public, curated, NFT-gated, and verified viewer's invited private_e2e lists
  router.get('/lists', (req, res) => {
    const verifiedViewer = mod.viewerAuth.verifyBearerHeader(req.get('Authorization') || '');
    res.json({ ok: true, lists: mod.db.listPublicLists(verifiedViewer) });
  });

  // Mint a transferable Bound-UTXO Split NFT (`entmoot-list`) for a Tier 3 Club list
  router.post('/lists/mint-pass', jsonParser, async (req, res) => {
    try {
      const { mint, sig, pow } = req.body || {};
      const powCheck = mod.pow.verifySolution(pow);
      if (!powCheck.ok) {
        return res.status(400).json({ ok: false, error: `PoW rejected: ${powCheck.error}` });
      }
      if (!mint || typeof mint !== 'object') {
        return res.status(400).json({ ok: false, error: 'mint object required' });
      }
      if (typeof mint.owner_pubkey !== 'string' || !RE_BASE58_PUBKEY.test(mint.owner_pubkey)) {
        return res.status(400).json({ ok: false, error: 'invalid owner_pubkey' });
      }
      if (!verifyCanonical(canonicalJson(mint), sig, mint.owner_pubkey)) {
        return res.status(401).json({ ok: false, error: 'invalid secp256k1 mint signature' });
      }

      const minted = await mintListPassNft(mod.app, {
        recipientPubkey: mint.owner_pubkey,
        listId: String(mint.list_id || ''),
        name: String(mint.name || 'Entmoot Club Pass').slice(0, 120),
        quantity: Number(mint.quantity || 10)
      });
      mod.db.upsertNftTracking(minted.tuple, minted.tx_sig);

      return res.status(201).json({
        ok: true,
        nft_id: minted.nft_id,
        creator: minted.creator,
        access_script: minted.access_script,
        access_hash: minted.access_hash,
        utxo_backed: minted.utxoBacked,
        mint_tx_sig: minted.tx_sig
      });
    } catch (err) {
      console.error('[Entmoot] POST /lists/mint-pass failed:', err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Grant / send a Club pass seat (`entmoot-list`) to a recipient pubkey (signed by list owner)
  router.post('/lists/grant-pass', jsonParser, async (req, res) => {
    try {
      const { grant, sig, pow } = req.body || {};
      const powCheck = mod.pow.verifySolution(pow);
      if (!powCheck.ok) {
        return res.status(400).json({ ok: false, error: `PoW rejected: ${powCheck.error}` });
      }
      if (!grant || typeof grant !== 'object') {
        return res.status(400).json({ ok: false, error: 'grant object required' });
      }
      if (
        typeof grant.owner_pubkey !== 'string' ||
        !RE_BASE58_PUBKEY.test(grant.owner_pubkey) ||
        typeof grant.recipient_pubkey !== 'string' ||
        !RE_BASE58_PUBKEY.test(grant.recipient_pubkey)
      ) {
        return res.status(400).json({ ok: false, error: 'invalid owner_pubkey or recipient_pubkey' });
      }
      if (!verifyCanonical(canonicalJson(grant), sig, grant.owner_pubkey)) {
        return res.status(401).json({ ok: false, error: 'invalid secp256k1 grant signature' });
      }

      const list = mod.db.getListById(String(grant.list_id || ''));
      if (!list || list.visibility !== 'nft_gated' || !list.nft_gate?.nft_id) {
        return res.status(404).json({ ok: false, error: 'Club pass-gated list not found' });
      }
      if (list.owner_pubkey !== grant.owner_pubkey) {
        return res.status(403).json({ ok: false, error: 'only the list owner can send Club pass seats' });
      }

      const qty = String(Math.min(Math.max(Number(grant.quantity) || 1, 1), 1000));
      const envelope = {
        module: 'Entmoot',
        request: 'list_pass_grant',
        data: grant,
        sig
      };
      const saitoTx = await mod.buildSignedSaitoTx(envelope);
      const txSig = saitoTx.signature || null;

      mod.db.upsertNftTracking(
        {
          nft_id: list.nft_gate.nft_id,
          nft_type: list.nft_gate.type || 'entmoot-list',
          creator_pubkey: list.nft_gate.creator,
          owner_pubkey: grant.recipient_pubkey,
          quantity: qty,
          deposit_nolan: '0'
        },
        txSig
      );
      await mod.propagateSaitoTx(saitoTx);

      return res.status(201).json({
        ok: true,
        list_id: list.list_id,
        nft_id: list.nft_gate.nft_id,
        recipient_pubkey: grant.recipient_pubkey,
        quantity: qty,
        tx_sig: txSig,
        pass_holders: mod.db.listNftHolders(list.nft_gate.nft_id)
      });
    } catch (err) {
      console.error('[Entmoot] POST /lists/grant-pass failed:', err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Profile lookup by 44-char pubkey or @handle
  router.get('/profile/:key', (req, res) => {
    const profile = mod.db.getProfile(String(req.params.key));
    if (!profile) {
      return res.status(404).json({ ok: false, error: 'profile not found' });
    }
    return res.json({ ok: true, profile });
  });

  // Username availability check
  router.get('/username/check', (req, res) => {
    const handle = normalizeHandle(req.query.handle);
    const excludeNftId = req.query.nft_id ? String(req.query.nft_id) : null;
    if (!RE_HANDLE.test(handle)) {
      return res.json({
        ok: true,
        handle,
        valid: false,
        available: false,
        reason: '3–30 chars: lowercase letters, numbers, _ or - (start/end alphanumeric)'
      });
    }
    const available = mod.db.isHandleAvailable(handle, excludeNftId);
    return res.json({ ok: true, handle, valid: true, available });
  });

  // Pattern 1 Username NFT claim: sponsors Bound-UTXO mint (or dev fallback) to user's pubkey
  router.post('/username/claim', jsonParser, async (req, res) => {
    try {
      const { claim, sig, pow } = req.body || {};

      const powCheck = mod.pow.verifySolution(pow);
      if (!powCheck.ok) {
        return res.status(400).json({ ok: false, error: `PoW rejected: ${powCheck.error}` });
      }

      if (!claim || typeof claim !== 'object') {
        return res.status(400).json({ ok: false, error: 'claim object required' });
      }

      const handle = normalizeHandle(claim.handle);
      if (!RE_HANDLE.test(handle)) {
        return res.status(400).json({ ok: false, error: 'invalid handle format' });
      }
      if (typeof claim.author_pubkey !== 'string' || !RE_BASE58_PUBKEY.test(claim.author_pubkey)) {
        return res.status(400).json({ ok: false, error: 'invalid author_pubkey' });
      }

      const rate = mod.pow.checkRateLimit(claim.author_pubkey);
      if (!rate.ok) {
        return res.status(429).json({ ok: false, error: rate.error });
      }

      const canonical = canonicalJson(claim);
      if (!verifyCanonical(canonical, sig, claim.author_pubkey)) {
        return res.status(401).json({ ok: false, error: 'invalid secp256k1 claim signature' });
      }

      // If this author already holds a Username NFT, direct them to edit via profile_update
      const existingProfile = mod.db.getProfile(claim.author_pubkey);
      if (existingProfile) {
        return res.status(409).json({
          ok: false,
          error: 'this key already holds a Username NFT; submit a profile_update revision instead',
          nft_id: existingProfile.nft_id
        });
      }

      if (!mod.db.isHandleAvailable(handle)) {
        return res.status(409).json({ ok: false, error: `handle "${handle}" is already claimed` });
      }

      const minted = await mintUsernameNft(mod.app, {
        recipientPubkey: claim.author_pubkey,
        handle
      });
      mod.db.upsertNftTracking(minted.tuple, minted.tx_sig);

      return res.status(201).json({
        ok: true,
        nft_id: minted.nft_id,
        utxo_backed: minted.utxoBacked,
        mint_tx_sig: minted.tx_sig
      });
    } catch (err) {
      console.error('[Entmoot] POST /username/claim failed:', err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Real-time Server-Sent Events stream
  router.get('/events', (req, res) => {
    const list = req.query.list ? String(req.query.list) : 'public';
    mod.sse.subscribe(req, res, { list });
  });

  // Content-addressed compressed binary photo upload
  router.post('/media', rawMediaParser, (req, res) => {
    const powPayload = req.get('X-Entmoot-Pow');
    if (powPayload) {
      const powCheck = mod.pow.verifySolution(powPayload);
      if (!powCheck.ok) {
        return res.status(400).json({ ok: false, error: `PoW rejected: ${powCheck.error}` });
      }
    }

    const expectedSha256 = req.get('X-Content-Sha256') || null;
    if (!Buffer.isBuffer(req.body)) {
      return res.status(400).json({ ok: false, error: 'expected raw image binary body' });
    }

    const saved = mod.media.put(req.body, expectedSha256);
    if (!saved.ok) {
      return res.status(400).json(saved);
    }

    return res.status(201).json({
      ok: true,
      sha256: saved.sha256,
      mime: saved.mime,
      bytes: saved.bytes,
      url: `/api/entmoot/media/${saved.sha256}`
    });
  });

  // Opaque AES-256-GCM encrypted photo upload for Tier 2 Private (Encrypted) lists
  router.post('/media/encrypted', rawMediaParser, (req, res) => {
    const expectedSha256 = req.get('X-Content-Sha256') || null;
    if (!Buffer.isBuffer(req.body)) {
      return res.status(400).json({ ok: false, error: 'expected raw encrypted binary body' });
    }
    const saved = mod.media.putEncrypted(req.body, expectedSha256);
    if (!saved.ok) {
      return res.status(400).json(saved);
    }
    return res.status(201).json({
      ok: true,
      sha256: saved.sha256,
      bytes: saved.bytes,
      url: `/api/entmoot/media/encrypted/${saved.sha256}`
    });
  });

  router.get('/media/encrypted/:sha256', (req, res) => {
    const found = mod.media.locateEncrypted(String(req.params.sha256).toLowerCase());
    if (!found) {
      return res.status(404).json({ ok: false, error: 'encrypted media not found' });
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    fs.createReadStream(found.filePath).pipe(res);
  });

  // Immutable cached photo streaming
  router.get('/media/:sha256', (req, res) => {
    const found = mod.media.locate(String(req.params.sha256).toLowerCase());
    if (!found) {
      return res.status(404).json({ ok: false, error: 'media not found' });
    }
    res.setHeader('Content-Type', found.mime);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    fs.createReadStream(found.filePath).pipe(res);
  });

  // Submit a client-signed canonical Entmoot meta-transaction -> relay onto Saito L1
  router.post('/tx', jsonParser, async (req, res) => {
    try {
      const { envelope, pow } = req.body || {};

      // 1. ALTCHA Proof-of-Work anti-spam gate
      const powCheck = mod.pow.verifySolution(pow);
      if (!powCheck.ok) {
        return res.status(400).json({ ok: false, error: `PoW rejected: ${powCheck.error}` });
      }

      // 2. Strict structural + size validation
      const validated = validateEnvelope(envelope);
      if (!validated.ok) {
        return res.status(400).json({ ok: false, error: validated.error });
      }

      // 3. Per-author rate limit
      const rate = mod.pow.checkRateLimit(validated.signerPubkey);
      if (!rate.ok) {
        return res.status(429).json({ ok: false, error: rate.error });
      }

      // 4. End-to-end cryptographic authorship check (Blake3 + secp256k1)
      if (!verifyCanonical(validated.canonicalString, envelope.sig, validated.signerPubkey)) {
        return res.status(401).json({ ok: false, error: 'invalid secp256k1 signature over canonical data' });
      }

      // 4b. When ENTMOOT_MAINCHAIN_REQUIRED=1, require live Saito peers before accepting writes
      const mainchainPeers = await mod.getConnectedPeerCount();
      if (process.env.ENTMOOT_MAINCHAIN_REQUIRED === '1' && mainchainPeers === 0) {
        return res.status(503).json({
          ok: false,
          error: 'Saito mainchain peers unavailable — retry once node connects to the network'
        });
      }

      // 5. Build & sign Saito L1 transaction first (before network broadcast)
      const saitoTx = await mod.buildSignedSaitoTx(envelope);
      const txSig = saitoTx.signature || null;

      // 6. Apply locally first so invalid revisions/auth/NFT-owner checks fail with 409 without polluting L1
      const applied = mod.applyVerifiedEnvelope(envelope, txSig);
      if (!applied.ok) {
        return res.status(409).json(applied);
      }

      // 7. Propagate onto Saito L1 (idempotent with onConfirmation)
      if (applied.status !== 'duplicate') {
        await mod.propagateSaitoTx(saitoTx);
      }

      return res.status(201).json({
        ok: true,
        ...applied,
        tx_sig: txSig,
        mainchain_peers: mainchainPeers
      });
    } catch (err) {
      console.error('[Entmoot] POST /tx failed:', err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Mount lightweight pubkey-signed /admin routes & signed Modtools export
  mountAdminRoutes(mod, router, express);

  expressapp.use('/api/entmoot', router);
}

module.exports = {
  mountEntmootRoutes,
  parseBbox,
  toGeoJson,
  toCsv
};
