import { useEffect, useMemo, useState } from 'preact/hooks';
import { fetchEncryptedMediaBytes, mediaUrl, submitSignedEnvelope } from '../lib/api';
import { ALLOWED_TAGS, formatTagLabel, normalizeTags } from '../lib/canonical';
import { decryptMediaBytes, encryptTreePayload, type ListKeyring } from '../lib/crypto-e2e';
import { downloadTreesCsv } from '../lib/csv';
import { formatShortDate, summarizeTreeHistory } from '../lib/history';
import { shortKey, signCanonicalData, type LocalIdentity } from '../lib/identity';
import { getListMeta } from '../lib/list-meta';
import type { TreeRecord } from '../lib/types';
import { IconChevron, IconClose, IconDownload, IconShare, ListVisibilityIcon } from './Icons';

interface TreeDetailSheetProps {
  tree: TreeRecord;
  identity: LocalIdentity;
  listKey: ListKeyring | null;
  canEdit: boolean;
  onShare: (tree: TreeRecord) => void;
  onEdit: (tree: TreeRecord) => void;
  onUpdated: (treeId: string) => void;
  onDeleted: (treeId: string) => void;
  onFilterAuthor: (author: string) => void;
  onFilterTag: (tag: string) => void;
  onClose: () => void;
}

export function TreeDetailSheet({
  tree,
  identity,
  listKey,
  canEdit,
  onShare,
  onEdit,
  onUpdated,
  onDeleted,
  onFilterAuthor,
  onFilterTag,
  onClose
}: TreeDetailSheetProps) {
  const attrs = tree.payload?.attrs || {};

  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [updatingOpen, setUpdatingOpen] = useState(false);
  const [savingUpdate, setSavingUpdate] = useState(false);

  // Quick status update fields
  const [uHealth, setUHealth] = useState(String(attrs.health || 'good'));
  const [uFlowering, setUFlowering] = useState(Boolean(attrs.flowering));
  const [uFruiting, setUFruiting] = useState(Boolean(attrs.fruiting));
  const [uDbh, setUDbh] = useState(attrs.dbh_cm != null ? String(attrs.dbh_cm) : '');
  const [uHeight, setUHeight] = useState(attrs.height_m != null ? String(attrs.height_m) : '');
  const [uTags, setUTags] = useState<string[]>(() => normalizeTags(tree.payload?.tags || []));
  const [uNote, setUNote] = useState('');

  const [showHistory, setShowHistory] = useState(() => (tree.revisions?.length || 0) > 1);
  const [decryptedUrls, setDecryptedUrls] = useState<Record<string, string>>({});

  useEffect(() => {
    const a = tree.payload?.attrs || {};
    setUHealth(String(a.health || 'good'));
    setUFlowering(Boolean(a.flowering));
    setUFruiting(Boolean(a.fruiting));
    setUDbh(a.dbh_cm != null ? String(a.dbh_cm) : '');
    setUHeight(a.height_m != null ? String(a.height_m) : '');
    setUTags(normalizeTags(tree.payload?.tags || []));
    setUNote('');
    setUpdatingOpen(false);
    setShowHistory((tree.revisions?.length || 0) > 1);
  }, [tree.tree_id, tree.rev]);

  const listMeta = getListMeta(tree.visibility);
  const photos = tree.payload?.photos || [];

  useEffect(() => {
    if (tree.visibility !== 'private_e2e' || !listKey || photos.length === 0) {
      return;
    }
    let cancelled = false;
    const urls: string[] = [];
    (async () => {
      const next: Record<string, string> = {};
      for (const p of photos) {
        try {
          const enc = await fetchEncryptedMediaBytes(p.sha256);
          const plain = await decryptMediaBytes(enc, listKey);
          const url = URL.createObjectURL(new Blob([plain as BlobPart], { type: p.mime }));
          urls.push(url);
          next[p.sha256] = url;
        } catch {
          // ignore unreadable photo
        }
      }
      if (!cancelled) setDecryptedUrls(next);
    })();
    return () => {
      cancelled = true;
      for (const u of urls) URL.revokeObjectURL(u);
    };
  }, [tree.tree_id, tree.visibility, listKey]);

  const history = useMemo(() => summarizeTreeHistory(tree.revisions || []), [tree.revisions]);

  const displayTitle =
    tree.name || tree.species_common || tree.species_scientific || 'Unnamed Tree';
  const authorLabel = tree.author_handle
    ? `@${tree.author_handle}`
    : shortKey(tree.original_author);
  const tags = tree.payload?.tags || [];

  const conditionParts: string[] = [];
  if (attrs.health) conditionParts.push(String(attrs.health));
  if (attrs.flowering) conditionParts.push('Flowering');
  if (attrs.fruiting) conditionParts.push('Fruiting');

  const handleSaveStatusUpdate = async (e: Event) => {
    e.preventDefault();
    if (savingUpdate) return;
    setError(null);
    setSavingUpdate(true);
    try {
      const nextAttrs: Record<string, unknown> = {
        ...attrs,
        health: uHealth,
        flowering: uFlowering,
        fruiting: uFruiting
      };
      if (uDbh.trim() && Number.isFinite(Number(uDbh))) nextAttrs.dbh_cm = Number(uDbh);
      else delete nextAttrs.dbh_cm;
      if (uHeight.trim() && Number.isFinite(Number(uHeight))) nextAttrs.height_m = Number(uHeight);
      else delete nextAttrs.height_m;
      if (uNote.trim()) nextAttrs.update_note = uNote.trim().slice(0, 280);
      else delete nextAttrs.update_note;

      const plaintextPayload = {
        lat: tree.lat ?? tree.payload.lat,
        lng: tree.lng ?? tree.payload.lng,
        gps_accuracy_m: tree.payload?.gps_accuracy_m ?? null,
        name: tree.name,
        species_common: tree.species_common,
        species_scientific: tree.species_scientific,
        description: tree.description,
        attrs: nextAttrs,
        photos: tree.payload?.photos || [],
        tags: normalizeTags(uTags)
      };

      let wirePayload: unknown = plaintextPayload;
      if (tree.visibility === 'private_e2e') {
        if (!listKey) throw new Error('Private list encryption key unavailable.');
        wirePayload = await encryptTreePayload(plaintextPayload, listKey);
      }

      const data = {
        v: 1,
        tree_id: tree.tree_id,
        rev: tree.rev + 1,
        prev_sig: tree.tip_sig,
        list_id: tree.list_id,
        author_pubkey: identity.publicKey,
        ts: Date.now(),
        visibility: tree.visibility,
        payload: wirePayload
      };

      await submitSignedEnvelope({
        module: 'Entmoot',
        request: 'tree_upsert',
        data,
        opt: { client: 'web-v1' },
        sig: signCanonicalData(data, identity.privateKey),
        access_hash: tree.access_hash || null
      });

      setUpdatingOpen(false);
      onUpdated(tree.tree_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Status update failed');
    } finally {
      setSavingUpdate(false);
    }
  };

  const handleDelete = async () => {
    if (!confirm('Remove this tree from the map? (Revision history remains auditable.)')) {
      return;
    }
    setDeleting(true);
    setError(null);
    try {
      const data = {
        v: 1,
        tree_id: tree.tree_id,
        rev: tree.rev + 1,
        prev_sig: tree.tip_sig,
        list_id: tree.list_id,
        author_pubkey: identity.publicKey,
        ts: Date.now(),
        reason: 'author_deleted'
      };
      const envelope = {
        module: 'Entmoot',
        request: 'tree_delete',
        data,
        opt: { client: 'web-v1' },
        sig: signCanonicalData(data, identity.privateKey),
        access_hash: null
      };
      await submitSignedEnvelope(envelope);
      onDeleted(tree.tree_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed');
      setDeleting(false);
    }
  };

  return (
    <aside class="sheet" aria-label="Tree details">
      <div class="sheet-handle" />
      <div class="sheet-header">
        <div>
          <h2 class="sheet-title">{displayTitle}</h2>
          {tree.species_scientific && <div class="sheet-subtitle">{tree.species_scientific}</div>}
        </div>
        <div style="display:flex; align-items:center; gap:2px">
          <button
            class="icon-btn"
            type="button"
            aria-label="Export tree to CSV"
            title="Export CSV"
            onClick={() => downloadTreesCsv([tree], displayTitle)}
          >
            <IconDownload size={16} />
          </button>
          {tree.visibility !== 'private_e2e' && (
            <button
              class="icon-btn"
              type="button"
              aria-label="Share tree link"
              title="Share link"
              onClick={() => onShare(tree)}
            >
              <IconShare size={16} />
            </button>
          )}
          <button class="icon-btn" type="button" aria-label="Close details" onClick={onClose}>
            <IconClose size={16} />
          </button>
        </div>
      </div>

      <div class="sheet-body">
        {tree.visibility !== 'public' && (
          <span
            class="tag-pill"
            style={`align-self:flex-start; background:${listMeta.badgeBg}; color:${listMeta.badgeColor}`}
          >
            <ListVisibilityIcon visibility={tree.visibility} size={13} />
            <span>{listMeta.shortBadge}</span>
          </span>
        )}
        {error && <div class="error-banner">{error}</div>}

        {photos.length > 0 && (
          <div class="photo-strip">
            {photos.map((p) => {
              const src =
                tree.visibility === 'private_e2e' ? decryptedUrls[p.sha256] : mediaUrl(p.sha256);
              return src ? (
                <img key={p.sha256} src={src} alt={displayTitle} loading="lazy" />
              ) : null;
            })}
          </div>
        )}

        {tree.description && <p style="margin:0; line-height:1.5">{tree.description}</p>}

        {tags.length > 0 && (
          <div class="tag-list">
            {tags.map((tag) => (
              <button
                key={tag}
                type="button"
                class="tag-pill"
                onClick={() => onFilterTag(tag)}
              >
                {formatTagLabel(tag)}
              </button>
            ))}
          </div>
        )}

        <div class="kv-list">
          <div class="kv-row">
            <span class="kv-label">Mapped by</span>
            <button
              type="button"
              class="kv-value"
              style="color:var(--forest-700); text-decoration:underline; text-underline-offset:3px"
              onClick={() =>
                onFilterAuthor(tree.author_handle ? `@${tree.author_handle}` : tree.original_author)
              }
            >
              {authorLabel}
            </button>
          </div>
          {tree.species_common && (
            <div class="kv-row">
              <span class="kv-label">Local name</span>
              <span class="kv-value">{tree.species_common}</span>
            </div>
          )}
          {conditionParts.length > 0 && (
            <div class="kv-row">
              <span class="kv-label">Condition</span>
              <span class="kv-value" style="text-transform:capitalize">
                {conditionParts.join(' · ')}
              </span>
            </div>
          )}
          {history.lastFloweredTs != null && (
            <div class="kv-row">
              <span class="kv-label">Last flowered</span>
              <span class="kv-value">
                {attrs.flowering
                  ? `Now (${formatShortDate(history.lastFloweredTs)})`
                  : formatShortDate(history.lastFloweredTs)}
              </span>
            </div>
          )}
          {history.lastFruitedTs != null && (
            <div class="kv-row">
              <span class="kv-label">Last fruited</span>
              <span class="kv-value">
                {attrs.fruiting
                  ? `Now (${formatShortDate(history.lastFruitedTs)})`
                  : formatShortDate(history.lastFruitedTs)}
              </span>
            </div>
          )}
          {attrs.dbh_cm != null && (
            <div class="kv-row">
              <span class="kv-label">Trunk DBH</span>
              <span class="kv-value">{String(attrs.dbh_cm)} cm</span>
            </div>
          )}
          {attrs.height_m != null && (
            <div class="kv-row">
              <span class="kv-label">Height</span>
              <span class="kv-value">{String(attrs.height_m)} m</span>
            </div>
          )}
          {tree.lat != null && tree.lng != null && (
            <div class="kv-row">
              <span class="kv-label">Coordinates</span>
              <span class="kv-value">
                {tree.lat.toFixed(5)}, {tree.lng.toFixed(5)}
              </span>
            </div>
          )}
        </div>

        {canEdit && !updatingOpen && (
          <div style="display:flex; gap:8px">
            <button
              type="button"
              class="btn-primary btn-grow"
              onClick={() => setUpdatingOpen(true)}
            >
              Update Status
            </button>
            <button type="button" class="btn-secondary" onClick={() => onEdit(tree)}>
              Edit
            </button>
            <button type="button" class="btn-danger" onClick={handleDelete} disabled={deleting}>
              {deleting ? '…' : 'Delete'}
            </button>
          </div>
        )}

        {canEdit && updatingOpen && (
          <form
            class="info-box"
            style="display:flex; flex-direction:column; gap:10px"
            onSubmit={handleSaveStatusUpdate}
          >
            <strong>Log Tree Observation / Status Update</strong>
            <div class="field">
              <label for="upd-health">Health</label>
              <select
                id="upd-health"
                class="select-input"
                value={uHealth}
                onChange={(e) => setUHealth((e.target as HTMLSelectElement).value)}
              >
                <option value="excellent">Excellent</option>
                <option value="good">Good</option>
                <option value="fair">Fair</option>
                <option value="poor">Poor</option>
                <option value="dead">Dead / Snag</option>
              </select>
            </div>

            <div class="field-row">
              <label style="display:flex; align-items:center; gap:8px; min-height:40px; cursor:pointer; font-size:14px">
                <input
                  type="checkbox"
                  checked={uFlowering}
                  onChange={(e) => setUFlowering((e.target as HTMLInputElement).checked)}
                />
                Currently flowering
              </label>
              <label style="display:flex; align-items:center; gap:8px; min-height:40px; cursor:pointer; font-size:14px">
                <input
                  type="checkbox"
                  checked={uFruiting}
                  onChange={(e) => setUFruiting((e.target as HTMLInputElement).checked)}
                />
                Currently fruiting
              </label>
            </div>

            <div class="field-row">
              <div class="field">
                <label for="upd-dbh">Trunk DBH (cm)</label>
                <input
                  id="upd-dbh"
                  class="text-input"
                  type="number"
                  inputMode="decimal"
                  min="0"
                  placeholder="cm"
                  value={uDbh}
                  onInput={(e) => setUDbh((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="field">
                <label for="upd-height">Height (m)</label>
                <input
                  id="upd-height"
                  class="text-input"
                  type="number"
                  inputMode="decimal"
                  min="0"
                  placeholder="m"
                  value={uHeight}
                  onInput={(e) => setUHeight((e.target as HTMLInputElement).value)}
                />
              </div>
            </div>

            <div class="field">
              <label>Tags</label>
              <div style="display:flex; gap:6px; flex-wrap:wrap">
                {ALLOWED_TAGS.map((t) => {
                  const active = uTags.includes(t.id);
                  return (
                    <button
                      key={t.id}
                      type="button"
                      class={`chip-btn${active ? ' active' : ''}`}
                      onClick={() =>
                        setUTags((prev) =>
                          prev.includes(t.id) ? prev.filter((x) => x !== t.id) : [...prev, t.id]
                        )
                      }
                    >
                      {t.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div class="field">
              <label for="upd-note">Observation note (optional)</label>
              <input
                id="upd-note"
                class="text-input"
                placeholder="e.g. Heavy spring blossoms on south side"
                maxLength={280}
                value={uNote}
                onInput={(e) => setUNote((e.target as HTMLInputElement).value)}
              />
            </div>

            <div style="display:flex; gap:8px">
              <button
                type="button"
                class="btn-secondary"
                onClick={() => setUpdatingOpen(false)}
                disabled={savingUpdate}
              >
                Cancel
              </button>
              <button type="submit" class="btn-primary btn-grow" disabled={savingUpdate}>
                {savingUpdate ? 'Saving to Saito…' : 'Save Update'}
              </button>
            </div>
          </form>
        )}

        {history.entries.length > 0 && (
          <div>
            <button
              type="button"
              class="disclosure-btn"
              aria-expanded={showHistory}
              onClick={() => setShowHistory((v) => !v)}
            >
              <span>Observation history ({history.entries.length})</span>
              <span
                style={`display:inline-flex; transition:transform 0.15s ease; transform:rotate(${showHistory ? '180deg' : '0deg'})`}
              >
                <IconChevron size={15} />
              </span>
            </button>
            {showHistory && (
              <div style="display:flex; flex-direction:column">
                {history.entries.map((entry) => (
                  <div key={entry.rev} class="history-item">
                    <div class="history-head">
                      <span>
                        {formatShortDate(entry.ts)} · {entry.authorLabel}
                      </span>
                      <span>
                        {entry.confirmedBlock != null
                          ? `block #${entry.confirmedBlock}`
                          : `v${entry.rev}`}
                      </span>
                    </div>
                    <div class="history-changes">{entry.changes.join(' · ')}</div>
                    {entry.note && <div class="history-note">“{entry.note}”</div>}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
