import { useEffect, useState } from 'preact/hooks';
import { fetchEncryptedMediaBytes, mediaUrl, submitSignedEnvelope } from '../lib/api';
import { decryptMediaBytes, type ListKeyring } from '../lib/crypto-e2e';
import { shortKey, signCanonicalData, type LocalIdentity } from '../lib/identity';
import { getListMeta } from '../lib/list-meta';
import type { TreeRecord } from '../lib/types';

interface TreeDetailSheetProps {
  tree: TreeRecord;
  identity: LocalIdentity;
  listKey: ListKeyring | null;
  onEdit: (tree: TreeRecord) => void;
  onDeleted: (treeId: string) => void;
  onFilterAuthor: (author: string) => void;
  onFilterTag: (tag: string) => void;
  onClose: () => void;
}

export function TreeDetailSheet({
  tree,
  identity,
  listKey,
  onEdit,
  onDeleted,
  onFilterAuthor,
  onFilterTag,
  onClose
}: TreeDetailSheetProps) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [decryptedUrls, setDecryptedUrls] = useState<Record<string, string>>({});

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

  const isOwner = tree.original_author === identity.publicKey;
  const displayTitle =
    tree.name || tree.species_common || tree.species_scientific || 'Unnamed Tree';
  const authorLabel = tree.author_handle
    ? `@${tree.author_handle}`
    : shortKey(tree.original_author);
  const attrs = tree.payload?.attrs || {};
  const tags = tree.payload?.tags || [];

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
        <button class="icon-btn" type="button" aria-label="Close details" onClick={onClose}>
          ✕
        </button>
      </div>

      <div class="sheet-body">
        {tree.visibility !== 'public' && (
          <span
            class="tag-pill"
            style={`align-self:flex-start; background:${listMeta.badgeBg}; color:${listMeta.badgeColor}`}
          >
            {listMeta.icon} {listMeta.shortBadge}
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
                #{tag}
              </button>
            ))}
          </div>
        )}

        <div class="info-grid">
          <button
            type="button"
            class="info-box"
            style="text-align:left"
            onClick={() => onFilterAuthor(tree.author_handle ? `@${tree.author_handle}` : tree.original_author)}
          >
            <strong>Mapped By</strong>
            {authorLabel}
          </button>
          {tree.species_common && (
            <div class="info-box">
              <strong>Species</strong>
              {tree.species_common}
            </div>
          )}
          {tree.lat != null && tree.lng != null && (
            <div class="info-box">
              <strong>Coordinates</strong>
              {tree.lat.toFixed(5)}, {tree.lng.toFixed(5)}
            </div>
          )}
          {attrs.health && (
            <div class="info-box">
              <strong>Health</strong>
              {String(attrs.health)}
              {attrs.fruiting ? ' · Fruiting' : ''}
            </div>
          )}
          {attrs.dbh_cm != null && (
            <div class="info-box">
              <strong>Trunk DBH</strong>
              {String(attrs.dbh_cm)} cm
            </div>
          )}
          {attrs.height_m != null && (
            <div class="info-box">
              <strong>Height</strong>
              {String(attrs.height_m)} m
            </div>
          )}
        </div>

        {isOwner && (
          <div style="display:flex; gap:8px">
            <button type="button" class="btn-primary btn-grow" onClick={() => onEdit(tree)}>
              Edit Tree
            </button>
            <button type="button" class="btn-danger" onClick={handleDelete} disabled={deleting}>
              {deleting ? 'Removing…' : 'Delete'}
            </button>
          </div>
        )}

        {tree.revisions && tree.revisions.length > 0 && (
          <div class="field">
            <label>On-Chain Revision History ({tree.revisions.length})</label>
            <div style="display:flex; flex-direction:column; gap:6px">
              {tree.revisions.map((r) => (
                <div key={r.rev} class="rev-item">
                  <span>
                    v{r.rev} · {r.request === 'tree_delete' ? 'deleted' : 'saved'}
                  </span>
                  <span>
                    {new Date(r.ts).toLocaleDateString()}
                    {r.tx_sig ? ` · tx ${r.tx_sig.slice(0, 8)}` : ''}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
