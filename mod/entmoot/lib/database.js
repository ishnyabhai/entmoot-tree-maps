'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

/**
 * Embedded SQLite WAL + R*Tree + FTS5 spatial & full-text database for Entmoot.
 * Uses Node's built-in node:sqlite (zero extra native packages).
 */
class EntmootDatabase {
  constructor(dbPath = ':memory:') {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this._initPragmas();
    this._initSchema();
  }

  _initPragmas() {
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  _initSchema() {
    const opts = this.db
      .prepare(
        "SELECT sqlite_compileoption_used('ENABLE_RTREE') AS rtree, sqlite_compileoption_used('ENABLE_FTS5') AS fts5"
      )
      .get();
    if (!opts || !opts.rtree || !opts.fts5) {
      throw new Error('SQLite must be compiled with ENABLE_RTREE and ENABLE_FTS5');
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS lists (
        list_id        TEXT PRIMARY KEY,
        rev            INTEGER NOT NULL,
        tip_sig        TEXT,
        owner_pubkey   TEXT NOT NULL,
        visibility     TEXT NOT NULL,
        name           TEXT NOT NULL,
        description    TEXT,
        write_policy   TEXT NOT NULL,
        nft_gate_json  TEXT,
        access_hash    TEXT,
        key_epoch      INTEGER NOT NULL DEFAULT 1,
        members_json   TEXT,
        envelope_json  TEXT,
        updated_at     INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS profiles (
        nft_id         TEXT PRIMARY KEY,
        handle         TEXT NOT NULL UNIQUE,
        display_name   TEXT,
        bio            TEXT,
        avatar_sha256  TEXT,
        owner_pubkey   TEXT NOT NULL,
        rev            INTEGER NOT NULL,
        tip_sig        TEXT NOT NULL,
        envelope_json  TEXT,
        updated_at     INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_profiles_owner ON profiles(owner_pubkey);

      CREATE TABLE IF NOT EXISTS nft_tracking (
        nft_id         TEXT PRIMARY KEY,
        nft_type       TEXT NOT NULL,
        creator_pubkey TEXT NOT NULL,
        owner_pubkey   TEXT NOT NULL,
        quantity       TEXT NOT NULL,
        deposit_nolan  TEXT NOT NULL,
        utxokey1       TEXT,
        utxokey2       TEXT,
        utxokey3       TEXT,
        last_tx_sig    TEXT,
        updated_at     INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_nft_owner ON nft_tracking(owner_pubkey, nft_type);

      CREATE TABLE IF NOT EXISTS nft_holders (
        nft_id         TEXT NOT NULL,
        owner_pubkey   TEXT NOT NULL,
        nft_type       TEXT NOT NULL,
        creator_pubkey TEXT NOT NULL,
        quantity       TEXT NOT NULL,
        last_tx_sig    TEXT,
        updated_at     INTEGER NOT NULL,
        PRIMARY KEY (nft_id, owner_pubkey)
      );

      CREATE INDEX IF NOT EXISTS idx_nft_holders_owner ON nft_holders(owner_pubkey, nft_type);

      CREATE TABLE IF NOT EXISTS trees (
        rowid           INTEGER PRIMARY KEY AUTOINCREMENT,
        tree_id         TEXT NOT NULL UNIQUE,
        list_id         TEXT NOT NULL,
        visibility      TEXT NOT NULL,
        original_author TEXT NOT NULL,
        author_pubkey   TEXT NOT NULL,
        rev             INTEGER NOT NULL,
        tip_sig         TEXT NOT NULL,
        lat             REAL,
        lng             REAL,
        name            TEXT,
        species_com     TEXT,
        species_sci     TEXT,
        description     TEXT,
        tags_text       TEXT,
        payload_json    TEXT NOT NULL,
        access_hash     TEXT,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL,
        deleted         INTEGER NOT NULL DEFAULT 0,
        mod_hidden      INTEGER NOT NULL DEFAULT 0
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS trees_rtree USING rtree(
        id,
        min_lat, max_lat,
        min_lng, max_lng
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS trees_fts USING fts5(
        tree_id UNINDEXED,
        name,
        species_com,
        species_sci,
        description,
        tags_text,
        author_handle
      );

      CREATE INDEX IF NOT EXISTS idx_trees_list ON trees(list_id, deleted, mod_hidden, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_trees_author ON trees(author_pubkey, deleted, mod_hidden);
      CREATE INDEX IF NOT EXISTS idx_trees_species ON trees(species_sci);
      CREATE INDEX IF NOT EXISTS idx_trees_name ON trees(name);

      CREATE TABLE IF NOT EXISTS tree_revisions (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        tree_id         TEXT NOT NULL,
        rev             INTEGER NOT NULL,
        request         TEXT NOT NULL,
        sig             TEXT NOT NULL,
        prev_sig        TEXT,
        author_pubkey   TEXT NOT NULL,
        envelope_json   TEXT NOT NULL,
        tx_sig          TEXT,
        confirmed_block INTEGER,
        ts              INTEGER NOT NULL,
        indexed_at      INTEGER NOT NULL,
        UNIQUE(tree_id, rev)
      );

      CREATE INDEX IF NOT EXISTS idx_tree_revisions_tree ON tree_revisions(tree_id, rev ASC);

      CREATE TABLE IF NOT EXISTS mod_actions (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        target_type   TEXT NOT NULL,
        target_id     TEXT NOT NULL,
        action        TEXT NOT NULL,
        reason        TEXT,
        actor_pubkey  TEXT,
        created_at    INTEGER NOT NULL
      );

      INSERT OR IGNORE INTO lists (
        list_id, rev, tip_sig, owner_pubkey, visibility, name, description,
        write_policy, nft_gate_json, access_hash, key_epoch, members_json, updated_at
      ) VALUES (
        'public', 1, NULL, 'public', 'public', 'Public Map',
        'Open crowdsourced community tree map.',
        '{"mode":"open","writers":[]}', NULL, NULL, 1, NULL, 0
      );
    `);

    // Safe column migrations for databases created prior to signed envelope export
    for (const stmt of [
      'ALTER TABLE lists ADD COLUMN envelope_json TEXT',
      'ALTER TABLE profiles ADD COLUMN envelope_json TEXT',
      'ALTER TABLE tree_revisions ADD COLUMN confirmed_block INTEGER'
    ]) {
      try {
        this.db.exec(stmt);
      } catch {
        // column already exists
      }
    }

    // Backfill nft_holders from any existing nft_tracking rows
    this.db.exec(`
      INSERT OR IGNORE INTO nft_holders (nft_id, owner_pubkey, nft_type, creator_pubkey, quantity, last_tx_sig, updated_at)
      SELECT nft_id, owner_pubkey, nft_type, creator_pubkey, quantity, last_tx_sig, updated_at FROM nft_tracking
    `);
  }

  close() {
    this.db.close();
  }

  _runInTx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  _resolveAuthorHandle(pubkey) {
    const row = this.db
      .prepare('SELECT handle FROM profiles WHERE owner_pubkey = ? ORDER BY updated_at DESC LIMIT 1')
      .get(pubkey);
    return row ? row.handle : '';
  }

  _canWriteToList(list, authorPubkey) {
    if (!authorPubkey) return false;
    if (!list) return false;
    if (list.list_id === 'public') return true;
    if (list.owner_pubkey === authorPubkey) return true;

    const policy = list.write_policy || {};
    const mode = policy.mode || (list.visibility === 'private_e2e' ? 'allowlist' : 'owner_only');

    if (list.visibility === 'private_e2e') {
      const m = Array.isArray(list.members)
        ? list.members.find((x) => x.pubkey === authorPubkey)
        : null;
      if (!m) return false;
      if (mode === 'open') return true;
      return m.role === 'owner' || m.role === 'editor';
    }

    if (mode === 'owner_only') return false;
    if (mode === 'open') return list.visibility === 'curated' || list.visibility === 'public';
    if (mode === 'allowlist' && Array.isArray(policy.writers)) {
      return policy.writers.includes(authorPubkey);
    }
    if (mode === 'nft_holders' && list.visibility === 'nft_gated' && list.nft_gate) {
      return this.doesPubkeyHoldMatchingNft({
        ownerPubkey: authorPubkey,
        nftType: list.nft_gate.type || 'entmoot-list',
        creatorPubkey: list.nft_gate.creator || null,
        nftId: list.nft_gate.nft_id || null
      });
    }
    return false;
  }

  _isAuthorizedTreeWriter(listId, existingTree, authorPubkey) {
    if (!authorPubkey) return false;

    if (listId === 'public') {
      if (!existingTree) return true;
      return existingTree.original_author === authorPubkey;
    }

    const list = this.getListById(listId);
    if (!list) return false;
    if (list.owner_pubkey === authorPubkey) return true;

    // Must still hold write permission on this list
    if (!this._canWriteToList(list, authorPubkey)) {
      return false;
    }

    if (!existingTree) {
      return true;
    }

    // On open / pass-holder write lists, non-owner writers can only edit their own trees;
    // on explicit editor allowlists (curated/club/private), approved editors can collaborate.
    const mode = list.write_policy?.mode || (list.visibility === 'private_e2e' ? 'allowlist' : 'owner_only');
    if (mode === 'open' || mode === 'nft_holders') {
      return existingTree.original_author === authorPubkey;
    }
    return true;
  }

  _syncFtsRow(treeId, fields) {
    this.db.prepare('DELETE FROM trees_fts WHERE tree_id = ?').run(treeId);
    if (!fields) {
      return;
    }
    this.db
      .prepare(
        `INSERT INTO trees_fts (tree_id, name, species_com, species_sci, description, tags_text, author_handle)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        treeId,
        fields.name || '',
        fields.species_com || '',
        fields.species_sci || '',
        fields.description || '',
        fields.tags_text || '',
        fields.author_handle || ''
      );
  }

  _syncRtreeRow(rowid, lat, lng) {
    this.db.prepare('DELETE FROM trees_rtree WHERE id = ?').run(rowid);
    if (typeof lat === 'number' && typeof lng === 'number') {
      this.db
        .prepare('INSERT INTO trees_rtree (id, min_lat, max_lat, min_lng, max_lng) VALUES (?, ?, ?, ?, ?)')
        .run(rowid, lat, lat, lng, lng);
    }
  }

  /**
   * Apply a validated & signature-verified tree_upsert envelope.
   */
  applyTreeUpsert(envelope, txSig = null, confirmedBlock = null) {
    const data = envelope.data;
    const isPrivate = data.visibility === 'private_e2e';
    const payload = data.payload;
    const payloadJson = JSON.stringify(payload);
    const now = Date.now();
    const blockNum =
      confirmedBlock != null && Number.isFinite(Number(confirmedBlock))
        ? Number(confirmedBlock)
        : null;

    return this._runInTx(() => {
      const existing = this.db.prepare('SELECT * FROM trees WHERE tree_id = ?').get(data.tree_id);

      // Idempotent duplicate check (upgrade confirmed_block when onConfirmation fires)
      if (existing && existing.rev === data.rev && existing.tip_sig === envelope.sig) {
        if (blockNum != null) {
          this.db
            .prepare(
              `UPDATE tree_revisions
               SET confirmed_block = COALESCE(confirmed_block, ?),
                   tx_sig = COALESCE(tx_sig, ?)
               WHERE tree_id = ? AND rev = ?`
            )
            .run(blockNum, txSig, data.tree_id, data.rev);
        }
        return {
          ok: true,
          status: 'duplicate',
          tree_id: data.tree_id,
          rev: data.rev,
          confirmed_block: blockNum
        };
      }

      if (data.rev === 1) {
        if (existing) {
          return { ok: false, error: 'tree_id already exists' };
        }
        if (!this._isAuthorizedTreeWriter(data.list_id, null, data.author_pubkey)) {
          return { ok: false, error: 'author is not authorized to create trees in this list' };
        }
      } else {
        if (!existing) {
          return { ok: false, error: 'cannot edit non-existent tree' };
        }
        if (data.rev !== existing.rev + 1) {
          return { ok: false, error: `expected rev ${existing.rev + 1}, got ${data.rev}` };
        }
        if (data.prev_sig !== existing.tip_sig) {
          return { ok: false, error: 'prev_sig does not match current tip_sig' };
        }
        if (data.list_id !== existing.list_id) {
          return { ok: false, error: 'cannot change list_id on edit' };
        }
        if (!this._isAuthorizedTreeWriter(existing.list_id, existing, data.author_pubkey)) {
          return { ok: false, error: 'author is not authorized to edit this tree' };
        }
      }

      const lat = isPrivate ? null : payload.lat;
      const lng = isPrivate ? null : payload.lng;
      const name = isPrivate ? null : payload.name || null;
      const speciesCom = isPrivate ? null : payload.species_common || null;
      const speciesSci = isPrivate ? null : payload.species_scientific || null;
      const description = isPrivate ? null : payload.description || null;
      const tagsText = isPrivate ? null : Array.isArray(payload.tags) ? payload.tags.join(' ') : '';

      let rowid;
      if (!existing) {
        const info = this.db
          .prepare(
            `INSERT INTO trees (
              tree_id, list_id, visibility, original_author, author_pubkey,
              rev, tip_sig, lat, lng, name, species_com, species_sci,
              description, tags_text, payload_json, access_hash,
              created_at, updated_at, deleted, mod_hidden
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`
          )
          .run(
            data.tree_id,
            data.list_id,
            data.visibility,
            data.author_pubkey,
            data.author_pubkey,
            data.rev,
            envelope.sig,
            lat,
            lng,
            name,
            speciesCom,
            speciesSci,
            description,
            tagsText,
            payloadJson,
            envelope.access_hash || null,
            data.ts,
            data.ts
          );
        rowid = Number(info.lastInsertRowid);
      } else {
        this.db
          .prepare(
            `UPDATE trees SET
              visibility = ?, author_pubkey = ?, rev = ?, tip_sig = ?,
              lat = ?, lng = ?, name = ?, species_com = ?, species_sci = ?,
              description = ?, tags_text = ?, payload_json = ?, access_hash = ?,
              updated_at = ?, deleted = 0
            WHERE tree_id = ?`
          )
          .run(
            data.visibility,
            data.author_pubkey,
            data.rev,
            envelope.sig,
            lat,
            lng,
            name,
            speciesCom,
            speciesSci,
            description,
            tagsText,
            payloadJson,
            envelope.access_hash || null,
            data.ts,
            data.tree_id
          );
        rowid = existing.rowid;
      }

      const modHidden = existing ? existing.mod_hidden : 0;
      if (!isPrivate && !modHidden) {
        this._syncRtreeRow(rowid, lat, lng);
        const authorHandle = this._resolveAuthorHandle(existing ? existing.original_author : data.author_pubkey);
        this._syncFtsRow(data.tree_id, {
          name,
          species_com: speciesCom,
          species_sci: speciesSci,
          description,
          tags_text: tagsText,
          author_handle: authorHandle
        });
      } else {
        this._syncRtreeRow(rowid, null, null);
        this._syncFtsRow(data.tree_id, null);
      }

      this.db
        .prepare(
          `INSERT INTO tree_revisions (
            tree_id, rev, request, sig, prev_sig, author_pubkey,
            envelope_json, tx_sig, confirmed_block, ts, indexed_at
          ) VALUES (?, ?, 'tree_upsert', ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          data.tree_id,
          data.rev,
          envelope.sig,
          data.prev_sig,
          data.author_pubkey,
          JSON.stringify(envelope),
          txSig,
          blockNum,
          data.ts,
          now
        );

      return {
        ok: true,
        status: existing ? 'updated' : 'created',
        tree_id: data.tree_id,
        rev: data.rev,
        confirmed_block: blockNum
      };
    });
  }

  /**
   * Apply a validated & signature-verified tree_delete tombstone.
   */
  applyTreeDelete(envelope, txSig = null, confirmedBlock = null) {
    const data = envelope.data;
    const now = Date.now();
    const blockNum =
      confirmedBlock != null && Number.isFinite(Number(confirmedBlock))
        ? Number(confirmedBlock)
        : null;

    return this._runInTx(() => {
      const existing = this.db.prepare('SELECT * FROM trees WHERE tree_id = ?').get(data.tree_id);
      if (!existing) {
        return { ok: false, error: 'cannot delete non-existent tree' };
      }
      if (existing.rev === data.rev && existing.tip_sig === envelope.sig) {
        if (blockNum != null) {
          this.db
            .prepare(
              `UPDATE tree_revisions
               SET confirmed_block = COALESCE(confirmed_block, ?),
                   tx_sig = COALESCE(tx_sig, ?)
               WHERE tree_id = ? AND rev = ?`
            )
            .run(blockNum, txSig, data.tree_id, data.rev);
        }
        return {
          ok: true,
          status: 'duplicate',
          tree_id: data.tree_id,
          rev: data.rev,
          confirmed_block: blockNum
        };
      }
      if (data.rev !== existing.rev + 1) {
        return { ok: false, error: `expected rev ${existing.rev + 1}, got ${data.rev}` };
      }
      if (data.prev_sig !== existing.tip_sig) {
        return { ok: false, error: 'prev_sig does not match current tip_sig' };
      }
      if (!this._isAuthorizedTreeWriter(existing.list_id, existing, data.author_pubkey)) {
        return { ok: false, error: 'author is not authorized to delete this tree' };
      }

      this.db
        .prepare('UPDATE trees SET rev = ?, tip_sig = ?, author_pubkey = ?, updated_at = ?, deleted = 1 WHERE tree_id = ?')
        .run(data.rev, envelope.sig, data.author_pubkey, data.ts, data.tree_id);

      this._syncRtreeRow(existing.rowid, null, null);
      this._syncFtsRow(data.tree_id, null);

      this.db
        .prepare(
          `INSERT INTO tree_revisions (
            tree_id, rev, request, sig, prev_sig, author_pubkey,
            envelope_json, tx_sig, confirmed_block, ts, indexed_at
          ) VALUES (?, ?, 'tree_delete', ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          data.tree_id,
          data.rev,
          envelope.sig,
          data.prev_sig,
          data.author_pubkey,
          JSON.stringify(envelope),
          txSig,
          blockNum,
          data.ts,
          now
        );

      return {
        ok: true,
        status: 'deleted',
        tree_id: data.tree_id,
        rev: data.rev,
        confirmed_block: blockNum
      };
    });
  }

  /**
   * Apply a validated & signature-verified list_upsert manifest.
   */
  applyListUpsert(envelope, { allowSnapshot = false } = {}) {
    const data = envelope.data;
    return this._runInTx(() => {
      const existing = this.db.prepare('SELECT * FROM lists WHERE list_id = ?').get(data.list_id);
      if (existing && existing.rev === data.rev && existing.tip_sig === envelope.sig) {
        return { ok: true, status: 'duplicate', list_id: data.list_id, rev: data.rev };
      }
      if (allowSnapshot) {
        if (existing) {
          if (existing.owner_pubkey !== data.owner_pubkey) {
            return { ok: false, error: 'only list owner can update manifest' };
          }
          if (data.rev <= existing.rev) {
            return { ok: true, status: 'duplicate', list_id: data.list_id, rev: existing.rev };
          }
        }
      } else if (data.rev === 1) {
        if (existing) return { ok: false, error: 'list_id already exists' };
      } else {
        if (!existing) return { ok: false, error: 'list_id does not exist' };
        if (existing.owner_pubkey !== data.owner_pubkey) {
          return { ok: false, error: 'only list owner can update manifest' };
        }
        if (data.rev !== existing.rev + 1 || data.prev_sig !== existing.tip_sig) {
          return { ok: false, error: 'list revision mismatch' };
        }
      }

      this.db
        .prepare(
          `INSERT INTO lists (
            list_id, rev, tip_sig, owner_pubkey, visibility, name, description,
            write_policy, nft_gate_json, access_hash, key_epoch, members_json, envelope_json, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(list_id) DO UPDATE SET
            rev = excluded.rev,
            tip_sig = excluded.tip_sig,
            visibility = excluded.visibility,
            name = excluded.name,
            description = excluded.description,
            write_policy = excluded.write_policy,
            nft_gate_json = excluded.nft_gate_json,
            access_hash = excluded.access_hash,
            key_epoch = excluded.key_epoch,
            members_json = excluded.members_json,
            envelope_json = excluded.envelope_json,
            updated_at = excluded.updated_at`
        )
        .run(
          data.list_id,
          data.rev,
          envelope.sig,
          data.owner_pubkey,
          data.visibility,
          data.name,
          data.description || null,
          JSON.stringify(data.write_policy),
          data.nft_gate ? JSON.stringify(data.nft_gate) : null,
          envelope.access_hash || null,
          data.key_epoch || 1,
          data.members ? JSON.stringify(data.members) : null,
          JSON.stringify(envelope),
          data.ts
        );

      return { ok: true, status: existing ? 'updated' : 'created', list_id: data.list_id, rev: data.rev };
    });
  }

  /**
   * Apply a Pattern 1 profile_update (caller must verify live slip2 NFT ownership first).
   */
  applyProfileUpdate(envelope, { allowSnapshot = false } = {}) {
    const data = envelope.data;
    const handle = data.handle.toLowerCase();

    return this._runInTx(() => {
      const existing = this.db.prepare('SELECT * FROM profiles WHERE nft_id = ?').get(data.nft_id);
      if (existing && existing.rev === data.rev && existing.tip_sig === envelope.sig) {
        return { ok: true, status: 'duplicate', nft_id: data.nft_id, handle };
      }
      if (allowSnapshot) {
        if (existing && data.rev <= existing.rev) {
          return { ok: true, status: 'duplicate', nft_id: data.nft_id, handle: existing.handle };
        }
      } else if (data.rev === 1) {
        if (existing) return { ok: false, error: 'profile for nft_id already exists' };
      } else {
        if (!existing) return { ok: false, error: 'profile does not exist' };
        if (data.rev !== existing.rev + 1 || data.prev_sig !== existing.tip_sig) {
          return { ok: false, error: 'profile revision mismatch' };
        }
      }

      // Deterministic first-confirmed-wins handle uniqueness across nft_ids
      const handleHolder = this.db.prepare('SELECT nft_id FROM profiles WHERE handle = ?').get(handle);
      if (handleHolder && handleHolder.nft_id !== data.nft_id) {
        return { ok: false, error: `handle "${handle}" is already claimed` };
      }

      this.db
        .prepare(
          `INSERT INTO profiles (
            nft_id, handle, display_name, bio, avatar_sha256, owner_pubkey, rev, tip_sig, envelope_json, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(nft_id) DO UPDATE SET
            handle = excluded.handle,
            display_name = excluded.display_name,
            bio = excluded.bio,
            avatar_sha256 = excluded.avatar_sha256,
            owner_pubkey = excluded.owner_pubkey,
            rev = excluded.rev,
            tip_sig = excluded.tip_sig,
            envelope_json = excluded.envelope_json,
            updated_at = excluded.updated_at`
        )
        .run(
          data.nft_id,
          handle,
          data.display_name || null,
          data.bio || null,
          data.avatar_sha256 || null,
          data.author_pubkey,
          data.rev,
          envelope.sig,
          JSON.stringify(envelope),
          data.ts
        );

      // Refresh FTS author_handle for this author's public/curated trees
      const authorTrees = this.db
        .prepare(
          `SELECT tree_id, name, species_com, species_sci, description, tags_text
           FROM trees
           WHERE original_author = ? AND visibility != 'private_e2e' AND deleted = 0 AND mod_hidden = 0`
        )
        .all(data.author_pubkey);
      for (const row of authorTrees) {
        this._syncFtsRow(row.tree_id, { ...row, author_handle: handle });
      }

      return { ok: true, status: existing ? 'updated' : 'created', nft_id: data.nft_id, handle };
    });
  }

  /**
   * Local Modtools-style hide/unhide by tree_id or author_pubkey.
   */
  setModHidden({ targetType, targetId, hidden, reason = null, actorPubkey = null }) {
    const flag = hidden ? 1 : 0;
    const now = Date.now();

    return this._runInTx(() => {
      let rows;
      if (targetType === 'tree') {
        this.db.prepare('UPDATE trees SET mod_hidden = ? WHERE tree_id = ?').run(flag, targetId);
        rows = this.db.prepare('SELECT * FROM trees WHERE tree_id = ?').all(targetId);
      } else if (targetType === 'author') {
        this.db.prepare('UPDATE trees SET mod_hidden = ? WHERE original_author = ?').run(flag, targetId);
        rows = this.db.prepare('SELECT * FROM trees WHERE original_author = ?').all(targetId);
      } else {
        throw new Error('targetType must be "tree" or "author"');
      }

      for (const row of rows) {
        if (flag === 1 || row.deleted === 1 || row.visibility === 'private_e2e') {
          this._syncRtreeRow(row.rowid, null, null);
          this._syncFtsRow(row.tree_id, null);
        } else {
          this._syncRtreeRow(row.rowid, row.lat, row.lng);
          this._syncFtsRow(row.tree_id, {
            name: row.name,
            species_com: row.species_com,
            species_sci: row.species_sci,
            description: row.description,
            tags_text: row.tags_text,
            author_handle: this._resolveAuthorHandle(row.original_author)
          });
        }
      }

      this.db
        .prepare(
          `INSERT INTO mod_actions (target_type, target_id, action, reason, actor_pubkey, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(targetType, targetId, flag ? 'hide' : 'unhide', reason, actorPubkey, now);

      return { affected: rows.length };
    });
  }

  /**
   * Build safe FTS5 prefix query from user input ("coast oak" -> "coast"* AND "oak"*).
   */
  _buildFtsQuery(raw) {
    const tokens = String(raw || '')
      .trim()
      .replace(/^@/, '')
      .split(/\s+/)
      .map((t) => t.replace(/[^a-zA-Z0-9_-]/g, ''))
      .filter(Boolean)
      .slice(0, 8);
    if (tokens.length === 0) return null;
    return tokens.map((t) => `"${t}"*`).join(' AND ');
  }

  /**
   * Query trees with optional spatial bbox (R*Tree), FTS5 search, list/author/species/tag filters,
   * and sorting (author, name, species, newest, oldest).
   */
  queryTrees({
    bbox = null,
    list = 'public',
    author = null,
    species = null,
    tag = null,
    q = null,
    sort = 'newest',
    order = null,
    limit = 200,
    offset = 0
  } = {}) {
    const joins = [
      'LEFT JOIN profiles p ON p.owner_pubkey = t.original_author'
    ];
    const where = ['t.deleted = 0', 't.mod_hidden = 0'];
    const params = [];

    if (list && list !== 'all') {
      where.push('t.list_id = ?');
      params.push(list);
    } else {
      // Never leak private_e2e rows in public "all" scans
      where.push("t.visibility IN ('public', 'curated')");
    }

    if (bbox) {
      const [minLng, minLat, maxLng, maxLat] = bbox;
      joins.push('INNER JOIN trees_rtree r ON r.id = t.rowid');
      where.push('r.min_lat <= ? AND r.max_lat >= ? AND r.min_lng <= ? AND r.max_lng >= ?');
      params.push(maxLat, minLat, maxLng, minLng);
    }

    if (author) {
      const cleanAuthor = String(author).trim();
      if (cleanAuthor.startsWith('@')) {
        where.push('p.handle = ?');
        params.push(cleanAuthor.slice(1).toLowerCase());
      } else {
        where.push('(t.original_author = ? OR p.handle = ?)');
        params.push(cleanAuthor, cleanAuthor.toLowerCase());
      }
    }

    if (species) {
      const like = `%${String(species).trim().toLowerCase()}%`;
      where.push('(LOWER(COALESCE(t.species_com, \'\')) LIKE ? OR LOWER(COALESCE(t.species_sci, \'\')) LIKE ?)');
      params.push(like, like);
    }

    if (tag) {
      const cleanTag = String(tag).trim().toLowerCase();
      where.push("(' ' || COALESCE(t.tags_text, '') || ' ') LIKE ?");
      params.push(`% ${cleanTag} %`);
    }

    const ftsQuery = this._buildFtsQuery(q);
    if (ftsQuery) {
      joins.push('INNER JOIN trees_fts f ON f.tree_id = t.tree_id');
      where.push('trees_fts MATCH ?');
      params.push(ftsQuery);
    }

    const dir =
      order && ['asc', 'desc'].includes(String(order).toLowerCase())
        ? String(order).toUpperCase()
        : sort === 'newest'
          ? 'DESC'
          : 'ASC';

    const sortMap = {
      newest: `t.updated_at ${dir}, t.rowid ${dir}`,
      oldest: `t.created_at ${dir}, t.rowid ${dir}`,
      author: `LOWER(COALESCE(p.handle, t.original_author)) ${dir}, t.updated_at DESC`,
      name: `LOWER(COALESCE(NULLIF(t.name, ''), NULLIF(t.species_com, ''), NULLIF(t.species_sci, ''), t.tree_id)) ${dir}`,
      species: `LOWER(COALESCE(NULLIF(t.species_sci, ''), NULLIF(t.species_com, ''), t.tree_id)) ${dir}`
    };
    const orderBy = sortMap[sort] || sortMap.newest;

    const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    const safeOffset = Math.max(Number(offset) || 0, 0);

    const joinSql = joins.join('\n');
    const whereSql = where.join(' AND ');

    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM trees t ${joinSql} WHERE ${whereSql}`)
      .get(...params);

    const rows = this.db
      .prepare(
        `SELECT
          t.tree_id, t.list_id, t.visibility, t.original_author, t.author_pubkey,
          t.rev, t.tip_sig, t.lat, t.lng, t.name, t.species_com, t.species_sci,
          t.description, t.tags_text, t.payload_json, t.access_hash,
          t.created_at, t.updated_at,
          p.handle AS author_handle, p.display_name AS author_display_name
        FROM trees t
        ${joinSql}
        WHERE ${whereSql}
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?`
      )
      .all(...params, safeLimit, safeOffset);

    const items = rows.map((row) => ({
      tree_id: row.tree_id,
      list_id: row.list_id,
      visibility: row.visibility,
      original_author: row.original_author,
      author_pubkey: row.author_pubkey,
      author_handle: row.author_handle || null,
      author_display_name: row.author_display_name || null,
      rev: row.rev,
      tip_sig: row.tip_sig,
      lat: row.lat,
      lng: row.lng,
      name: row.name,
      species_common: row.species_com,
      species_scientific: row.species_sci,
      description: row.description,
      payload: JSON.parse(row.payload_json),
      access_hash: row.access_hash,
      created_at: row.created_at,
      updated_at: row.updated_at
    }));

    return {
      total: Number(countRow?.total || 0),
      limit: safeLimit,
      offset: safeOffset,
      items
    };
  }

  getTreeById(treeId) {
    const row = this.db
      .prepare(
        `SELECT t.*, p.handle AS author_handle, p.display_name AS author_display_name
         FROM trees t
         LEFT JOIN profiles p ON p.owner_pubkey = t.original_author
         WHERE t.tree_id = ?`
      )
      .get(treeId);
    if (!row || row.mod_hidden === 1) {
      return null;
    }

    const revRows = this.db
      .prepare(
        `SELECT r.rev, r.request, r.sig, r.prev_sig, r.author_pubkey, r.envelope_json,
                r.tx_sig, r.confirmed_block, r.ts, r.indexed_at,
                rp.handle AS author_handle
         FROM tree_revisions r
         LEFT JOIN profiles rp ON rp.owner_pubkey = r.author_pubkey
         WHERE r.tree_id = ?
         ORDER BY r.rev ASC`
      )
      .all(treeId);

    const revisions = revRows.map((r) => {
      let snapshot = null;
      if (r.request === 'tree_upsert' && r.envelope_json) {
        try {
          const env = JSON.parse(r.envelope_json);
          const p = env?.data?.payload;
          if (env?.data?.visibility === 'private_e2e') {
            snapshot = { encrypted_payload: p };
          } else if (p && typeof p === 'object') {
            snapshot = {
              name: p.name || null,
              species_common: p.species_common || null,
              species_scientific: p.species_scientific || null,
              attrs: p.attrs || {}
            };
          }
        } catch {
          // ignore malformed snapshot
        }
      }
      return {
        rev: r.rev,
        request: r.request,
        sig: r.sig,
        prev_sig: r.prev_sig,
        author_pubkey: r.author_pubkey,
        author_handle: r.author_handle || null,
        tx_sig: r.tx_sig,
        confirmed_block: r.confirmed_block,
        ts: r.ts,
        indexed_at: r.indexed_at,
        snapshot
      };
    });

    return {
      tree_id: row.tree_id,
      list_id: row.list_id,
      visibility: row.visibility,
      original_author: row.original_author,
      author_pubkey: row.author_pubkey,
      author_handle: row.author_handle || null,
      author_display_name: row.author_display_name || null,
      rev: row.rev,
      tip_sig: row.tip_sig,
      lat: row.lat,
      lng: row.lng,
      name: row.name,
      species_common: row.species_com,
      species_scientific: row.species_sci,
      description: row.description,
      payload: JSON.parse(row.payload_json),
      access_hash: row.access_hash,
      created_at: row.created_at,
      updated_at: row.updated_at,
      deleted: row.deleted === 1,
      revisions
    };
  }

  _parseListRow(row) {
    if (!row) return null;
    return {
      list_id: row.list_id,
      rev: row.rev,
      tip_sig: row.tip_sig,
      owner_pubkey: row.owner_pubkey,
      visibility: row.visibility,
      name: row.name,
      description: row.description,
      write_policy: JSON.parse(row.write_policy || '{"mode":"owner_only","writers":[]}'),
      nft_gate: row.nft_gate_json ? JSON.parse(row.nft_gate_json) : null,
      access_hash: row.access_hash,
      key_epoch: row.key_epoch,
      members: row.members_json ? JSON.parse(row.members_json) : [],
      updated_at: row.updated_at,
      tree_count: row.tree_count != null ? Number(row.tree_count) : undefined
    };
  }

  getListById(listId) {
    const row = this.db
      .prepare(
        `SELECT l.*,
          (SELECT COUNT(*) FROM trees t WHERE t.list_id = l.list_id AND t.deleted = 0 AND t.mod_hidden = 0) AS tree_count
         FROM lists l WHERE l.list_id = ?`
      )
      .get(listId);
    return this._parseListRow(row);
  }

  doesPubkeyHoldMatchingNft({ ownerPubkey, nftType, creatorPubkey = null, nftId = null }) {
    if (!ownerPubkey) return false;
    const where = ['owner_pubkey = ?', 'nft_type = ?'];
    const params = [ownerPubkey, nftType];
    if (creatorPubkey) {
      where.push('creator_pubkey = ?');
      params.push(creatorPubkey);
    }
    if (nftId) {
      where.push('nft_id = ?');
      params.push(String(nftId).toLowerCase());
    }
    const row = this.db
      .prepare(`SELECT nft_id FROM nft_holders WHERE ${where.join(' AND ')} LIMIT 1`)
      .get(...params);
    return Boolean(row);
  }

  listNftHolders(nftId) {
    if (!nftId) return [];
    return this.db
      .prepare(
        `SELECT h.owner_pubkey, h.quantity, h.updated_at, p.handle
         FROM nft_holders h
         LEFT JOIN profiles p ON p.owner_pubkey = h.owner_pubkey
         WHERE h.nft_id = ?
         ORDER BY h.updated_at ASC`
      )
      .all(String(nftId).toLowerCase())
      .map((r) => ({
        pubkey: r.owner_pubkey,
        handle: r.handle || null,
        quantity: r.quantity,
        updated_at: r.updated_at
      }));
  }

  listPublicLists(viewerPubkey = null) {
    const rows = this.db
      .prepare(
        `SELECT
          l.*,
          COUNT(t.rowid) AS tree_count
        FROM lists l
        LEFT JOIN trees t ON t.list_id = l.list_id AND t.deleted = 0 AND t.mod_hidden = 0
        GROUP BY l.list_id
        ORDER BY CASE WHEN l.list_id = 'public' THEN 0 ELSE 1 END, l.name ASC`
      )
      .all();

    const visible = [];
    for (const row of rows) {
      const parsed = this._parseListRow(row);
      if (parsed.visibility === 'private_e2e') {
        if (!viewerPubkey) continue;
        const memberEntry = parsed.members.find((m) => m.pubkey === viewerPubkey);
        if (parsed.owner_pubkey !== viewerPubkey && !memberEntry) {
          continue;
        }
        visible.push({
          ...parsed,
          my_role: parsed.owner_pubkey === viewerPubkey ? 'owner' : memberEntry?.role || 'reader',
          my_wrapped_key: memberEntry
            ? { wrapped_key: memberEntry.wrapped_key, iv: memberEntry.iv }
            : null,
          has_access: true,
          can_write: this._canWriteToList(parsed, viewerPubkey)
        });
      } else if (parsed.visibility === 'nft_gated') {
        const hasAccess = Boolean(
          viewerPubkey &&
            (parsed.owner_pubkey === viewerPubkey ||
              (parsed.nft_gate &&
                this.doesPubkeyHoldMatchingNft({
                  ownerPubkey: viewerPubkey,
                  nftType: parsed.nft_gate.type || 'entmoot-list',
                  creatorPubkey: parsed.nft_gate.creator || null,
                  nftId: parsed.nft_gate.nft_id || null
                })))
        );
        visible.push({
          ...parsed,
          members: [],
          pass_holders:
            viewerPubkey && parsed.owner_pubkey === viewerPubkey && parsed.nft_gate?.nft_id
              ? this.listNftHolders(parsed.nft_gate.nft_id)
              : undefined,
          has_access: hasAccess,
          can_write: this._canWriteToList(parsed, viewerPubkey)
        });
      } else {
        visible.push({
          ...parsed,
          members: [],
          has_access: true,
          can_write: parsed.list_id === 'public' ? true : this._canWriteToList(parsed, viewerPubkey)
        });
      }
    }
    return visible;
  }

  /**
   * Crowdsourced species autocomplete from already-mapped public/curated trees.
   */
  getSpeciesSuggestions(q = '', limit = 20) {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
    const cleaned = String(q || '').trim().toLowerCase();
    if (cleaned) {
      const like = `%${cleaned}%`;
      return this.db
        .prepare(
          `SELECT
            COALESCE(species_com, '') AS species_common,
            COALESCE(species_sci, '') AS species_scientific,
            COUNT(*) AS count
          FROM trees
          WHERE deleted = 0 AND mod_hidden = 0 AND visibility IN ('public', 'curated')
            AND (species_com IS NOT NULL OR species_sci IS NOT NULL)
            AND (LOWER(COALESCE(species_com, '')) LIKE ? OR LOWER(COALESCE(species_sci, '')) LIKE ?)
          GROUP BY LOWER(COALESCE(species_com, '')), LOWER(COALESCE(species_sci, ''))
          ORDER BY count DESC, species_common ASC
          LIMIT ?`
        )
        .all(like, like, safeLimit)
        .map((r) => ({
          species_common: r.species_common || null,
          species_scientific: r.species_scientific || null,
          count: Number(r.count)
        }));
    }

    return this.db
      .prepare(
        `SELECT
          COALESCE(species_com, '') AS species_common,
          COALESCE(species_sci, '') AS species_scientific,
          COUNT(*) AS count
        FROM trees
        WHERE deleted = 0 AND mod_hidden = 0 AND visibility IN ('public', 'curated')
          AND (species_com IS NOT NULL OR species_sci IS NOT NULL)
        GROUP BY LOWER(COALESCE(species_com, '')), LOWER(COALESCE(species_sci, ''))
        ORDER BY count DESC, species_common ASC
        LIMIT ?`
      )
      .all(safeLimit)
      .map((r) => ({
        species_common: r.species_common || null,
        species_scientific: r.species_scientific || null,
        count: Number(r.count)
      }));
  }

  /**
   * Upsert live Bound-UTXO NFT tracking state (mints, transfers, and ATR rebroadcasts).
   * If an entmoot-handle NFT moves to a new slip2 owner, syncs profiles.owner_pubkey
   * so only the new owner can sign subsequent profile_update revisions.
   */
  upsertNftTracking(tuple, txSig = null) {
    const now = Date.now();
    return this._runInTx(() => {
      this.db
        .prepare(
          `INSERT INTO nft_tracking (
            nft_id, nft_type, creator_pubkey, owner_pubkey, quantity, deposit_nolan,
            utxokey1, utxokey2, utxokey3, last_tx_sig, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(nft_id) DO UPDATE SET
            owner_pubkey = excluded.owner_pubkey,
            quantity = excluded.quantity,
            deposit_nolan = excluded.deposit_nolan,
            utxokey1 = COALESCE(excluded.utxokey1, nft_tracking.utxokey1),
            utxokey2 = COALESCE(excluded.utxokey2, nft_tracking.utxokey2),
            utxokey3 = COALESCE(excluded.utxokey3, nft_tracking.utxokey3),
            last_tx_sig = COALESCE(excluded.last_tx_sig, nft_tracking.last_tx_sig),
            updated_at = excluded.updated_at`
        )
        .run(
          tuple.nft_id,
          tuple.nft_type,
          tuple.creator_pubkey,
          tuple.owner_pubkey,
          String(tuple.quantity || '1'),
          String(tuple.deposit_nolan || '0'),
          tuple.utxokey1 || null,
          tuple.utxokey2 || null,
          tuple.utxokey3 || null,
          txSig,
          now
        );

      if (tuple.nft_type === 'entmoot-handle') {
        // 1-of-1 handle NFT: replace prior holder cleanly on transfer
        this.db.prepare('DELETE FROM nft_holders WHERE nft_id = ?').run(tuple.nft_id);
        const existingProfile = this.db
          .prepare('SELECT nft_id, owner_pubkey, handle FROM profiles WHERE nft_id = ?')
          .get(tuple.nft_id);
        if (existingProfile && existingProfile.owner_pubkey !== tuple.owner_pubkey) {
          this.db
            .prepare('UPDATE profiles SET owner_pubkey = ?, updated_at = ? WHERE nft_id = ?')
            .run(tuple.owner_pubkey, now, tuple.nft_id);
        }
      }

      this.db
        .prepare(
          `INSERT INTO nft_holders (
            nft_id, owner_pubkey, nft_type, creator_pubkey, quantity, last_tx_sig, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(nft_id, owner_pubkey) DO UPDATE SET
            quantity = excluded.quantity,
            last_tx_sig = COALESCE(excluded.last_tx_sig, nft_holders.last_tx_sig),
            updated_at = excluded.updated_at`
        )
        .run(
          tuple.nft_id,
          tuple.owner_pubkey,
          tuple.nft_type,
          tuple.creator_pubkey,
          String(tuple.quantity || '1'),
          txSig,
          now
        );

      return { ok: true, nft_id: tuple.nft_id, owner_pubkey: tuple.owner_pubkey };
    });
  }

  getNftTracking(nftId) {
    return this.db.prepare('SELECT * FROM nft_tracking WHERE nft_id = ?').get(nftId) || null;
  }

  isHandleAvailable(handle, excludeNftId = null) {
    const normalized = String(handle || '').trim().toLowerCase();
    const row = this.db.prepare('SELECT nft_id FROM profiles WHERE handle = ?').get(normalized);
    if (!row) return true;
    return Boolean(excludeNftId && row.nft_id === excludeNftId);
  }

  getProfile(pubkeyOrHandle) {
    const raw = String(pubkeyOrHandle || '').trim();
    if (!raw) return null;
    const byHandle = raw.startsWith('@') ? raw.slice(1).toLowerCase() : raw.toLowerCase();
    const row =
      this.db
        .prepare(
          `SELECT p.*, n.utxokey1, n.utxokey2, n.utxokey3, n.deposit_nolan
           FROM profiles p
           LEFT JOIN nft_tracking n ON n.nft_id = p.nft_id
           WHERE p.owner_pubkey = ? OR p.handle = ?
           ORDER BY p.updated_at DESC
           LIMIT 1`
        )
        .get(raw, byHandle) || null;
    if (!row) return null;
    return {
      nft_id: row.nft_id,
      handle: row.handle,
      display_name: row.display_name,
      bio: row.bio,
      avatar_sha256: row.avatar_sha256,
      owner_pubkey: row.owner_pubkey,
      rev: row.rev,
      tip_sig: row.tip_sig,
      updated_at: row.updated_at,
      utxo_backed: Boolean(row.utxokey2)
    };
  }

  listModerationQueue({ filter = 'all', limit = 100, offset = 0 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const safeOffset = Math.max(Number(offset) || 0, 0);
    let where = "t.visibility != 'private_e2e'";
    if (filter === 'hidden') where += ' AND t.mod_hidden = 1';
    else if (filter === 'active') where += ' AND t.deleted = 0 AND t.mod_hidden = 0';
    else if (filter === 'deleted') where += ' AND t.deleted = 1';

    const countRow = this.db.prepare(`SELECT COUNT(*) AS total FROM trees t WHERE ${where}`).get();
    const rows = this.db
      .prepare(
        `SELECT t.tree_id, t.list_id, t.name, t.species_com, t.species_sci,
                t.original_author, t.rev, t.deleted, t.mod_hidden, t.updated_at,
                p.handle AS author_handle
         FROM trees t
         LEFT JOIN profiles p ON p.owner_pubkey = t.original_author
         WHERE ${where}
         ORDER BY t.updated_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(safeLimit, safeOffset);

    const recentActions = this.db
      .prepare('SELECT * FROM mod_actions ORDER BY created_at DESC LIMIT 25')
      .all();

    return {
      total: Number(countRow?.total || 0),
      items: rows.map((r) => ({
        ...r,
        deleted: r.deleted === 1,
        mod_hidden: r.mod_hidden === 1
      })),
      recentActions
    };
  }

  getModerationExport() {
    const hiddenTrees = this.db
      .prepare('SELECT tree_id FROM trees WHERE mod_hidden = 1 ORDER BY tree_id ASC')
      .all()
      .map((r) => r.tree_id);
    const hiddenAuthors = this.db
      .prepare(
        `SELECT DISTINCT target_id FROM mod_actions m1
         WHERE target_type = 'author' AND action = 'hide'
           AND NOT EXISTS (
             SELECT 1 FROM mod_actions m2
             WHERE m2.target_type = 'author' AND m2.target_id = m1.target_id
               AND m2.action = 'unhide' AND m2.created_at > m1.created_at
           )
         ORDER BY target_id ASC`
      )
      .all()
      .map((r) => r.target_id);
    return { hidden_trees: hiddenTrees, hidden_authors: hiddenAuthors };
  }

  /**
   * Export signed, self-verifying event envelopes for peer VPS swarm catch-up.
   * Any newly launched Entmoot VPS can ingest these envelopes and re-verify
   * every secp256k1 signature locally without trusting the source host.
   */
  exportSyncBatch({ since = 0, limit = 500 } = {}) {
    const safeSince = Math.max(Number(since) || 0, 0);
    const safeLimit = Math.min(Math.max(Number(limit) || 500, 1), 1000);

    const treeRevisions = this.db
      .prepare(
        `SELECT envelope_json, tx_sig, indexed_at
         FROM tree_revisions
         WHERE indexed_at > ?
         ORDER BY indexed_at ASC, id ASC
         LIMIT ?`
      )
      .all(safeSince, safeLimit)
      .map((r) => ({
        envelope: JSON.parse(r.envelope_json),
        tx_sig: r.tx_sig,
        indexed_at: r.indexed_at
      }));

    const listRows = this.db
      .prepare(
        `SELECT * FROM lists
         WHERE list_id != 'public' AND updated_at > ?
         ORDER BY updated_at ASC
         LIMIT 200`
      )
      .all(safeSince);

    const lists = listRows.map((r) => this._parseListRow(r));
    const listEnvelopes = listRows
      .filter((r) => Boolean(r.envelope_json))
      .map((r) => ({ envelope: JSON.parse(r.envelope_json), updated_at: r.updated_at }));

    const profileEnvelopes = this.db
      .prepare(
        `SELECT envelope_json, updated_at FROM profiles
         WHERE envelope_json IS NOT NULL AND updated_at > ?
         ORDER BY updated_at ASC
         LIMIT 500`
      )
      .all(safeSince)
      .map((r) => ({ envelope: JSON.parse(r.envelope_json), updated_at: r.updated_at }));

    const trackedNfts = this.db
      .prepare(
        `SELECT nft_id, nft_type, creator_pubkey, owner_pubkey, quantity, '0' AS deposit_nolan, last_tx_sig, updated_at
         FROM nft_holders
         WHERE updated_at > ?
         ORDER BY updated_at ASC
         LIMIT 500`
      )
      .all(safeSince);

    const lastIndexedAt =
      treeRevisions.length > 0 ? treeRevisions[treeRevisions.length - 1].indexed_at : safeSince;

    return {
      since: safeSince,
      cursor: lastIndexedAt,
      tree_revisions: treeRevisions,
      lists,
      list_envelopes: listEnvelopes,
      profile_envelopes: profileEnvelopes,
      tracked_nfts: trackedNfts
    };
  }

  getStats() {
    const trees = this.db
      .prepare('SELECT COUNT(*) AS count FROM trees WHERE deleted = 0 AND mod_hidden = 0')
      .get();
    const hiddenTrees = this.db
      .prepare('SELECT COUNT(*) AS count FROM trees WHERE mod_hidden = 1')
      .get();
    const revisions = this.db.prepare('SELECT COUNT(*) AS count FROM tree_revisions').get();
    const lists = this.db.prepare('SELECT COUNT(*) AS count FROM lists').get();
    const profiles = this.db.prepare('SELECT COUNT(*) AS count FROM profiles').get();
    const trackedNfts = this.db.prepare('SELECT COUNT(*) AS count FROM nft_tracking').get();
    return {
      trees: Number(trees.count),
      hiddenTrees: Number(hiddenTrees.count),
      revisions: Number(revisions.count),
      lists: Number(lists.count),
      profiles: Number(profiles.count),
      trackedNfts: Number(trackedNfts.count)
    };
  }
}

module.exports = EntmootDatabase;
