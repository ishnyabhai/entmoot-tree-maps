import { mediaUrl } from '../lib/api';
import { shortKey } from '../lib/identity';
import type { TreeRecord } from '../lib/types';

interface DirectorySheetProps {
  items: TreeRecord[];
  total: number;
  loading: boolean;
  onSelect: (tree: TreeRecord) => void;
  onClose: () => void;
}

export function DirectorySheet({ items, total, loading, onSelect, onClose }: DirectorySheetProps) {
  return (
    <aside class="sheet sheet-left" aria-label="Tree directory">
      <div class="sheet-handle" />
      <div class="sheet-header">
        <div>
          <h2 class="sheet-title">Trees ({total})</h2>
          <div class="sheet-subtitle">Tap any tree to jump to it on the map</div>
        </div>
        <button class="icon-btn" type="button" aria-label="Close list" onClick={onClose}>
          ✕
        </button>
      </div>

      <div class="sheet-body">
        {loading && <div class="status-banner">Loading trees…</div>}
        {!loading && items.length === 0 && (
          <div class="info-box">
            No trees match your current search or filters. Tap <strong>+ Add Tree</strong> to map
            one!
          </div>
        )}
        {items.map((tree) => {
          const thumb = tree.payload?.photos?.[0]?.thumb_sha256;
          const displayTitle =
            tree.name || tree.species_common || tree.species_scientific || 'Unnamed Tree';
          const authorLabel = tree.author_handle
            ? `@${tree.author_handle}`
            : shortKey(tree.original_author);

          return (
            <button
              key={tree.tree_id}
              type="button"
              class="tree-card"
              onClick={() => onSelect(tree)}
            >
              {thumb ? (
                <img class="tree-thumb" src={mediaUrl(thumb)} alt={displayTitle} loading="lazy" />
              ) : (
                <div class="tree-thumb" aria-hidden="true">
                  🌳
                </div>
              )}
              <div class="tree-card-info">
                <div class="tree-card-title">{displayTitle}</div>
                {tree.species_scientific && (
                  <div class="tree-card-sci">{tree.species_scientific}</div>
                )}
                <div class="tree-card-meta">
                  <span>By {authorLabel}</span>
                  <span>•</span>
                  <span>{new Date(tree.updated_at).toLocaleDateString()}</span>
                </div>
                {tree.payload?.tags?.length > 0 && (
                  <div class="tag-list" style="margin-top:4px">
                    {tree.payload.tags.slice(0, 3).map((tag) => (
                      <span key={tag} class="tag-pill">
                        #{tag}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </button>
          );
        })}
      </div>
    </aside>
  );
}
