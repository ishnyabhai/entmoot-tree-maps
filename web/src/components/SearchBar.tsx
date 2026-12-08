import { useState } from 'preact/hooks';
import { getListMeta } from '../lib/list-meta';
import type { QueryFilters, SortMode, TreeListInfo } from '../lib/types';

interface SearchBarProps {
  filters: QueryFilters;
  lists: TreeListInfo[];
  activeList: TreeListInfo | null;
  myPubkey: string;
  onChange: (next: QueryFilters) => void;
  onOpenLists: () => void;
  onOpenIdentity: () => void;
}

export function SearchBar({
  filters,
  lists,
  activeList,
  myPubkey,
  onChange,
  onOpenLists,
  onOpenIdentity
}: SearchBarProps) {
  const [trayOpen, setTrayOpen] = useState(false);
  const activeMeta = getListMeta(activeList?.visibility);

  const activeFilterCount =
    (filters.list !== 'public' ? 1 : 0) +
    (filters.author ? 1 : 0) +
    (filters.tag ? 1 : 0) +
    (filters.sort !== 'newest' ? 1 : 0);

  const isMineActive = Boolean(myPubkey) && filters.author === myPubkey;

  const update = (patch: Partial<QueryFilters>) => {
    onChange({ ...filters, ...patch });
  };

  return (
    <div class="top-bar">
      <div class="search-pill">
        <span class="brand-mark" aria-hidden="true">E</span>
        <input
          class="search-input"
          type="search"
          placeholder="Search trees, species, @author…"
          value={filters.q}
          onInput={(e) => update({ q: (e.target as HTMLInputElement).value })}
          aria-label="Search trees"
        />
        {filters.q && (
          <button
            class="icon-btn"
            type="button"
            aria-label="Clear search"
            onClick={() => update({ q: '' })}
          >
            ✕
          </button>
        )}
        <button
          class={`icon-btn${trayOpen || activeFilterCount > 0 ? ' active' : ''}`}
          type="button"
          aria-label="Filters and sorting"
          onClick={() => setTrayOpen((v) => !v)}
        >
          <span>Filter</span>
          {activeFilterCount > 0 && <span class="badge-dot">{activeFilterCount}</span>}
        </button>
        <button
          class="icon-btn"
          type="button"
          aria-label="Tree lists"
          title="Switch or create tree lists"
          onClick={onOpenLists}
        >
          {activeMeta.icon}
        </button>
        <button
          class="icon-btn"
          type="button"
          aria-label="Device identity and backup"
          title="Your device key & backup"
          onClick={onOpenIdentity}
        >
          🔑
        </button>
      </div>

      {activeList && activeList.list_id !== 'public' && (
        <button
          type="button"
          class="chip-btn"
          style={`align-self:flex-start; background:${activeMeta.badgeBg}; color:${activeMeta.badgeColor}; border-color:${activeMeta.pinColor}; box-shadow:var(--shadow-sm)`}
          onClick={onOpenLists}
        >
          <strong>
            {activeMeta.icon} {activeList.name}
          </strong>
          <span style="opacity:0.8">· {activeMeta.shortBadge}</span>
        </button>
      )}

      {trayOpen && (
        <div class="filter-tray">
          <select
            class="chip-select"
            aria-label="Filter by list"
            value={filters.list}
            onChange={(e) => update({ list: (e.target as HTMLSelectElement).value })}
          >
            {lists.length === 0 && <option value="public">Public Map</option>}
            {lists.map((l) => (
              <option key={l.list_id} value={l.list_id}>
                {l.name} ({l.tree_count})
              </option>
            ))}
          </select>

          <select
            class="chip-select"
            aria-label="Sort trees"
            value={filters.sort}
            onChange={(e) => {
              const sort = (e.target as HTMLSelectElement).value as SortMode;
              update({ sort, order: sort === 'newest' ? 'desc' : 'asc' });
            }}
          >
            <option value="newest">Sort: Newest</option>
            <option value="author">Sort: Author</option>
            <option value="name">Sort: Name</option>
            <option value="species">Sort: Species</option>
            <option value="oldest">Sort: Oldest</option>
          </select>

          <button
            type="button"
            class="chip-btn"
            aria-label="Toggle sort order"
            onClick={() => update({ order: filters.order === 'asc' ? 'desc' : 'asc' })}
          >
            {filters.order === 'asc' ? '↑ Asc' : '↓ Desc'}
          </button>

          <button
            type="button"
            class={`chip-btn${isMineActive ? ' active' : ''}`}
            onClick={() => update({ author: isMineActive ? '' : myPubkey })}
          >
            My Trees
          </button>

          {filters.author && !isMineActive && (
            <button
              type="button"
              class="chip-btn chip-clear"
              onClick={() => update({ author: '' })}
            >
              Author: {filters.author.slice(0, 10)}… ✕
            </button>
          )}

          {filters.tag && (
            <button
              type="button"
              class="chip-btn chip-clear"
              onClick={() => update({ tag: '' })}
            >
              #{filters.tag} ✕
            </button>
          )}

          {activeFilterCount > 0 && (
            <button
              type="button"
              class="chip-btn chip-clear"
              onClick={() =>
                onChange({ list: 'public', q: '', author: '', tag: '', sort: 'newest', order: 'desc' })
              }
            >
              Reset
            </button>
          )}
        </div>
      )}
    </div>
  );
}
