import { mediaUrl } from '../lib/api';
import { downloadTreesCsv, getTreeQuantity } from '../lib/csv';
import { shortKey } from '../lib/identity';
import type { TreeListInfo, TreeRecord } from '../lib/types';
import { IconClose, IconDownload, IconLeaf, ListVisibilityIcon } from './Icons';

interface DirectorySheetProps {
  items: TreeRecord[];
  total: number;
  loading: boolean;
  activeList: TreeListInfo | null;
  onOpenLists: () => void;
  onSelect: (tree: TreeRecord) => void;
  onClose: () => void;
}

export function DirectorySheet({
  items,
  total,
  loading,
  activeList,
  onOpenLists,
  onSelect,
  onClose
}: DirectorySheetProps) {
  const heading = activeList && activeList.list_id !== 'public' ? activeList.name : 'Trees';
  const totalTreeCount = items.reduce((acc, t) => acc + getTreeQuantity(t), 0);
  const subtitle =
    totalTreeCount > items.length
      ? `${total} ${total === 1 ? 'pin' : 'pins'} · ${totalTreeCount.toLocaleString()} trees`
      : total === 1
        ? '1 tree mapped'
        : `${total} trees mapped`;

  return (
    <aside class="sheet sheet-left" aria-label="Tree directory">
      <div class="sheet-handle" />
      <div class="sheet-header">
        <div>
          <h2 class="sheet-title">{heading}</h2>
          <div class="sheet-subtitle">{subtitle}</div>
        </div>
        <div style="display:flex; align-items:center; gap:4px">
          {items.length > 0 && (
            <button
              class="icon-btn"
              type="button"
              aria-label="Export list to CSV"
              title="Export CSV"
              onClick={() => downloadTreesCsv(items, heading)}
            >
              <IconDownload size={16} />
            </button>
          )}
          <button type="button" class="chip-btn" onClick={onOpenLists}>
            <ListVisibilityIcon visibility={activeList?.visibility} size={14} />
            <span>Lists</span>
          </button>
          <button class="icon-btn" type="button" aria-label="Close list" onClick={onClose}>
            <IconClose size={16} />
          </button>
        </div>
      </div>

      <div class="sheet-body">
        {loading && <div class="status-banner">Loading trees…</div>}
        {!loading && items.length === 0 && (
          <div class="info-box">
            No trees match this view yet. Tap <strong>Add</strong> on the map to record one.
          </div>
        )}
        {items.map((tree) => {
          const thumb = tree.payload?.photos?.[0]?.thumb_sha256;
          const displayTitle =
            tree.name || tree.species_common || tree.species_scientific || 'Unnamed Tree';
          const authorLabel = tree.author_handle
            ? `@${tree.author_handle}`
            : shortKey(tree.original_author);
          const qty = getTreeQuantity(tree);

          return (
            <button
              key={tree.tree_id}
              type="button"
              class="tree-card"
              onClick={() => onSelect(tree)}
            >
              {thumb && tree.visibility !== 'private_e2e' ? (
                <img class="tree-thumb" src={mediaUrl(thumb)} alt={displayTitle} loading="lazy" />
              ) : (
                <div class="tree-thumb" aria-hidden="true">
                  <IconLeaf size={20} />
                </div>
              )}
              <div class="tree-card-info">
                <div style="display:flex; align-items:center; justify-content:space-between; gap:6px">
                  <div class="tree-card-title">{displayTitle}</div>
                  {qty > 1 && (
                    <span class="tag-pill" style="flex-shrink:0">
                      ×{qty.toLocaleString()}
                    </span>
                  )}
                </div>
                {tree.species_scientific && (
                  <div class="tree-card-sci">{tree.species_scientific}</div>
                )}
                <div class="tree-card-meta">
                  <span>{authorLabel}</span>
                  <span>·</span>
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
