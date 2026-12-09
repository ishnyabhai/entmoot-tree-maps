import { useState } from 'preact/hooks';
import { ALLOWED_TAGS, formatTagLabel } from '../lib/canonical';
import { getListMeta } from '../lib/list-meta';
import type { QueryFilters, SortMode, TreeListInfo } from '../lib/types';
import {
  IconClose,
  IconSearch,
  IconSliders,
  IconUser,
  ListVisibilityIcon
} from './Icons';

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
        <span class="search-lead">
          <IconSearch size={17} />
        </span>
        <input
          class="search-input"
          type="search"
          placeholder="Search trees or species…"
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
            <IconClose size={15} />
          </button>
        )}
        <button
          class={`icon-btn${trayOpen ? ' active' : ''}`}
          type="button"
          aria-label="Filters and sorting"
          title="Filter & sort"
          onClick={() => setTrayOpen((v) => !v)}
        >
          <IconSliders size={17} />
          {activeFilterCount > 0 && <span class="dot-indicator" aria-hidden="true" />}
        </button>
        <button
          class="icon-btn"
          type="button"
          aria-label="Your profile and device key"
          title="Profile & device key"
          onClick={onOpenIdentity}
        >
          <IconUser size={17} />
        </button>
      </div>

      {activeList && activeList.list_id !== 'public' && (
        <button
          type="button"
          class="list-context-pill"
          style={`background:${activeMeta.badgeBg}; color:${activeMeta.badgeColor}`}
          onClick={onOpenLists}
        >
          <ListVisibilityIcon visibility={activeList.visibility} size={14} />
          <span>{activeList.name}</span>
          <span style="opacity:0.72">· {activeMeta.shortBadge}</span>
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

          <button
            type="button"
            class="chip-btn"
            onClick={() => {
              setTrayOpen(false);
              onOpenLists();
            }}
          >
            <ListVisibilityIcon visibility={activeList?.visibility} size={14} />
            <span>Manage Lists</span>
          </button>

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

          <select
            class="chip-select"
            aria-label="Filter by tag"
            value={filters.tag}
            onChange={(e) => update({ tag: (e.target as HTMLSelectElement).value })}
          >
            <option value="">All Tags</option>
            {ALLOWED_TAGS.map((t) => (
              <option key={t.id} value={t.id}>
                Tag: {t.label}
              </option>
            ))}
          </select>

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
              <span>Author: {filters.author.slice(0, 10)}…</span>
              <IconClose size={12} />
            </button>
          )}

          {filters.tag && (
            <button
              type="button"
              class="chip-btn chip-clear"
              onClick={() => update({ tag: '' })}
            >
              <span>{formatTagLabel(filters.tag)}</span>
              <IconClose size={12} />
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
