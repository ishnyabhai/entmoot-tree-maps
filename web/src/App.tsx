import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  fetchAdminStatus,
  fetchLists,
  fetchProfile,
  fetchTreeDetail,
  fetchTreesDirectory,
  fetchTreesGeoJson,
  setViewerAuthProvider,
  subscribeEvents
} from './lib/api';
import {
  decryptTreePayload,
  unwrapKeyringFromOwner,
  type EncryptedTreePayload,
  type ListKeyring
} from './lib/crypto-e2e';
import { loadOrCreateIdentity, signRawMessage, type LocalIdentity } from './lib/identity';
import type {
  QueryFilters,
  TreeGeoJsonCollection,
  TreeListInfo,
  TreeRecord,
  UserProfile
} from './lib/types';
import { AddTreeSheet } from './components/AddTreeSheet';
import { AdminModal } from './components/AdminModal';
import { DirectorySheet } from './components/DirectorySheet';
import { IconCrosshair, IconLayers, IconLock, IconPlus } from './components/Icons';
import { IdentityModal } from './components/IdentityModal';
import { ListsModal } from './components/ListsModal';
import { SearchBar } from './components/SearchBar';
import { TreeDetailSheet } from './components/TreeDetailSheet';
import { TreeMap, type MapHandle } from './components/TreeMap';

const EMPTY_GEOJSON: TreeGeoJsonCollection = { type: 'FeatureCollection', features: [] };

type Mode =
  | { kind: 'browse' }
  | { kind: 'directory' }
  | { kind: 'pinning'; editingTree: TreeRecord | null }
  | { kind: 'form'; coords: { lat: number; lng: number }; editingTree: TreeRecord | null }
  | { kind: 'detail'; tree: TreeRecord };

export function App() {
  const mapRef = useRef<MapHandle | null>(null);
  const bboxRef = useRef<[number, number, number, number] | null>(null);
  const gpsWatchRef = useRef<number | null>(null);

  const [identity, setIdentity] = useState<LocalIdentity | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [adminOpen, setAdminOpen] = useState(() => window.location.hash === '#admin');
  const [listsOpen, setListsOpen] = useState(false);
  const [lists, setLists] = useState<TreeListInfo[]>([]);
  const [listKeys, setListKeys] = useState<Record<string, ListKeyring>>({});
  const [filters, setFilters] = useState<QueryFilters>({
    list: 'public',
    q: '',
    author: '',
    tag: '',
    sort: 'newest',
    order: 'desc'
  });

  const [geojson, setGeojson] = useState<TreeGeoJsonCollection>(EMPTY_GEOJSON);
  const [directoryItems, setDirectoryItems] = useState<TreeRecord[]>([]);
  const [directoryTotal, setDirectoryTotal] = useState(0);
  const [directoryLoading, setDirectoryLoading] = useState(false);

  const [mode, setMode] = useState<Mode>({ kind: 'browse' });
  const [centerCoords, setCenterCoords] = useState<{ lat: number; lng: number }>({
    lat: 37.765,
    lng: -122.45
  });
  const [gpsAccuracyM, setGpsAccuracyM] = useState<number | null>(null);
  const [locating, setLocating] = useState(false);
  const [identityOpen, setIdentityOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
    }, 3200);
  }, []);

  const refreshListsForIdentity = useCallback(async (id: LocalIdentity | null) => {
    try {
      if (id) {
        setViewerAuthProvider({
          pubkey: id.publicKey,
          signMessage: (msg) => signRawMessage(msg, id.privateKey)
        });
      }
      const res = await fetchLists();
      setLists(res.lists);
      if (id) {
        const unwrapped: Record<string, ListKeyring> = {};
        for (const l of res.lists) {
          if (l.visibility === 'private_e2e' && l.my_wrapped_key) {
            try {
              unwrapped[l.list_id] = await unwrapKeyringFromOwner(
                l.my_wrapped_key.wrapped_key,
                l.my_wrapped_key.iv,
                id.privateKey,
                l.owner_pubkey
              );
            } catch {
              // Key unreadable
            }
          }
        }
        setListKeys(unwrapped);
      }
    } catch {
      // ignore
    }
  }, []);

  // Silent cryptographic identity + profile/admin/lists lookup on first visit
  useEffect(() => {
    loadOrCreateIdentity()
      .then((id) => {
        setIdentity(id);
        refreshListsForIdentity(id);
        fetchProfile(id.publicKey).then(setProfile).catch(() => {});
        fetchAdminStatus(id.publicKey)
          .then((st) => setIsAdmin(Boolean(st.isAdmin)))
          .catch(() => {});
      })
      .catch(console.error);

    const onHash = () => {
      if (window.location.hash === '#admin') setAdminOpen(true);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [refreshListsForIdentity]);

  const activeList = lists.find((l) => l.list_id === filters.list) || null;
  const activeListKey = activeList ? listKeys[activeList.list_id] || null : null;

  const decryptPrivateRecords = useCallback(
    async (rawItems: TreeRecord[], keyring: ListKeyring, activeFilters: QueryFilters): Promise<TreeRecord[]> => {
      const out: TreeRecord[] = [];
      for (const item of rawItems) {
        try {
          const enc = item.payload as unknown as EncryptedTreePayload;
          if (!enc || enc.alg !== 'AES-256-GCM') continue;
          const plain = await decryptTreePayload(enc, keyring);
          out.push({
            ...item,
            lat: plain.lat,
            lng: plain.lng,
            name: plain.name,
            species_common: plain.species_common,
            species_scientific: plain.species_scientific,
            description: plain.description,
            payload: plain
          });
        } catch {
          // Unable to decrypt (e.g. different key epoch)
        }
      }

      // Apply exact same client-side search, author, tag & sort controls in memory
      const q = activeFilters.q.trim().toLowerCase();
      const filtered = out.filter((t) => {
        if (activeFilters.author && t.original_author !== activeFilters.author) return false;
        if (activeFilters.tag && !(t.payload.tags || []).includes(activeFilters.tag.toLowerCase())) {
          return false;
        }
        if (q) {
          const hay = [
            t.name,
            t.species_common,
            t.species_scientific,
            t.description,
            ...(t.payload.tags || [])
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      const dir = activeFilters.order === 'asc' ? 1 : -1;
      filtered.sort((a, b) => {
        if (activeFilters.sort === 'name') {
          return (a.name || a.species_common || '').localeCompare(b.name || b.species_common || '') * dir;
        }
        if (activeFilters.sort === 'species') {
          return (a.species_scientific || a.species_common || '').localeCompare(
            b.species_scientific || b.species_common || ''
          ) * dir;
        }
        if (activeFilters.sort === 'author') {
          return (a.author_handle || a.original_author).localeCompare(b.author_handle || b.original_author) * dir;
        }
        if (activeFilters.sort === 'oldest') {
          return (a.created_at - b.created_at) * dir;
        }
        return (a.updated_at - b.updated_at) * dir;
      });
      return filtered;
    },
    []
  );

  const refreshMapData = useCallback(
    async (activeBbox = bboxRef.current, activeFilters = filters) => {
      if (!activeBbox) return;
      try {
        const currentList = lists.find((l) => l.list_id === activeFilters.list);
        if (currentList?.visibility === 'private_e2e') {
          const key = listKeys[currentList.list_id];
          if (!key) {
            setGeojson(EMPTY_GEOJSON);
            return;
          }
          const raw = await fetchTreesDirectory({ list: currentList.list_id }, 500, 0);
          const decrypted = await decryptPrivateRecords(raw.items, key, activeFilters);
          setGeojson({
            type: 'FeatureCollection',
            features: decrypted
              .filter((t) => typeof t.lat === 'number' && typeof t.lng === 'number')
              .map((t) => ({
                type: 'Feature',
                id: t.tree_id,
                geometry: { type: 'Point', coordinates: [t.lng!, t.lat!] },
                properties: {
                  tree_id: t.tree_id,
                  list_id: t.list_id,
                  visibility: t.visibility,
                  rev: t.rev,
                  tip_sig: t.tip_sig,
                  name: t.name,
                  species_common: t.species_common,
                  species_scientific: t.species_scientific,
                  description: t.description,
                  author_pubkey: t.original_author,
                  author_handle: t.author_handle,
                  author_display_name: t.author_display_name,
                  tags: t.payload.tags || [],
                  photos: t.payload.photos || [],
                  attrs: t.payload.attrs || {},
                  created_at: t.created_at,
                  updated_at: t.updated_at
                }
              }))
          });
          return;
        }

        const fc = await fetchTreesGeoJson(activeBbox, activeFilters);
        setGeojson(fc);
      } catch (err) {
        if (err instanceof Error && err.message.includes('Pass required')) {
          setGeojson(EMPTY_GEOJSON);
          showToast(err.message);
        }
      }
    },
    [filters, lists, listKeys, identity, decryptPrivateRecords, showToast]
  );

  const refreshDirectory = useCallback(
    async (activeFilters = filters) => {
      setDirectoryLoading(true);
      try {
        const currentList = lists.find((l) => l.list_id === activeFilters.list);
        if (currentList?.visibility === 'private_e2e') {
          const key = listKeys[currentList.list_id];
          if (!key) {
            setDirectoryItems([]);
            setDirectoryTotal(0);
            return;
          }
          const raw = await fetchTreesDirectory({ list: currentList.list_id }, 500, 0);
          const decrypted = await decryptPrivateRecords(raw.items, key, activeFilters);
          setDirectoryItems(decrypted);
          setDirectoryTotal(decrypted.length);
          return;
        }

        const res = await fetchTreesDirectory(activeFilters, 100, 0);
        setDirectoryItems(res.items);
        setDirectoryTotal(res.total);
      } catch (err) {
        setDirectoryItems([]);
        setDirectoryTotal(0);
        if (err instanceof Error && err.message.includes('Pass required')) {
          showToast(err.message);
        }
      } finally {
        setDirectoryLoading(false);
      }
    },
    [filters, lists, listKeys, identity, decryptPrivateRecords, showToast]
  );

  // Re-query when filters change
  useEffect(() => {
    const timer = setTimeout(() => {
      refreshMapData(bboxRef.current, filters);
      if (mode.kind === 'directory') {
        refreshDirectory(filters);
      }
    }, 180);
    return () => clearTimeout(timer);
  }, [filters, mode.kind, refreshMapData, refreshDirectory]);

  // Keep latest callbacks in refs so EventSource only reconnects when filters.list changes
  const sseRefreshRef = useRef({
    refreshMapData,
    refreshDirectory,
    refreshListsForIdentity,
    identity,
    modeKind: mode.kind
  });
  sseRefreshRef.current = {
    refreshMapData,
    refreshDirectory,
    refreshListsForIdentity,
    identity,
    modeKind: mode.kind
  };

  // Live SSE updates from headless Saito node
  useEffect(() => {
    return subscribeEvents(filters.list, () => {
      sseRefreshRef.current.refreshMapData();
      sseRefreshRef.current.refreshListsForIdentity(sseRefreshRef.current.identity);
      if (sseRefreshRef.current.modeKind === 'directory') {
        sseRefreshRef.current.refreshDirectory();
      }
    });
  }, [filters.list]);

  const stopGpsWatch = useCallback(() => {
    if (gpsWatchRef.current != null && navigator.geolocation) {
      navigator.geolocation.clearWatch(gpsWatchRef.current);
      gpsWatchRef.current = null;
    }
    setLocating(false);
  }, []);

  useEffect(() => () => stopGpsWatch(), [stopGpsWatch]);

  const requestHighAccuracyGps = useCallback(
    (flyZoom = 17) => {
      if (!navigator.geolocation) {
        showToast('GPS is not supported in this browser.');
        return;
      }
      stopGpsWatch();
      setLocating(true);

      const handlePos = (pos: GeolocationPosition) => {
        const { latitude, longitude, accuracy } = pos.coords;
        setGpsAccuracyM(accuracy);
        mapRef.current?.setUserLocation(longitude, latitude, accuracy);
        mapRef.current?.flyTo(longitude, latitude, flyZoom);
        if (accuracy <= 15) {
          stopGpsWatch();
        }
      };

      const handleErr = (err: GeolocationPositionError) => {
        stopGpsWatch();
        showToast(err.code === 1 ? 'Location permission denied — drag the map to place pin.' : 'GPS lock timed out.');
      };

      gpsWatchRef.current = navigator.geolocation.watchPosition(handlePos, handleErr, {
        enableHighAccuracy: true,
        timeout: 10_000,
        maximumAge: 20_000
      });

      // Hard battery cap: stop watch after 12s even if accuracy > 15m
      setTimeout(() => stopGpsWatch(), 12_000);
    },
    [showToast, stopGpsWatch]
  );

  const handleViewportChange = useCallback(
    (bbox: [number, number, number, number], center: { lat: number; lng: number }) => {
      bboxRef.current = bbox;
      setCenterCoords(center);
      refreshMapData(bbox, filters);
    },
    [filters, refreshMapData]
  );

  const openTreeDetail = useCallback(
    async (treeId: string) => {
      try {
        const res = await fetchTreeDetail(treeId);
        let tree = res.tree;
        if (tree.visibility === 'private_e2e') {
          const key = listKeys[tree.list_id];
          if (key) {
            const plain = await decryptTreePayload(
              tree.payload as unknown as EncryptedTreePayload,
              key
            );
            tree = {
              ...tree,
              lat: plain.lat,
              lng: plain.lng,
              name: plain.name,
              species_common: plain.species_common,
              species_scientific: plain.species_scientific,
              description: plain.description,
              payload: plain
            };
          }
        }
        setMode({ kind: 'detail', tree });
        if (tree.lat != null && tree.lng != null) {
          mapRef.current?.flyTo(tree.lng, tree.lat, 16);
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Could not load tree');
      }
    },
    [identity, listKeys, showToast]
  );

  const startAddTree = () => {
    setMode({ kind: 'pinning', editingTree: null });
    requestHighAccuracyGps(18);
  };

  return (
    <div class="app-shell">
      <TreeMap
        geojson={geojson}
        onViewportChange={handleViewportChange}
        onSelectTree={openTreeDetail}
        mapRef={mapRef}
      />

      {mode.kind !== 'pinning' && (
        <SearchBar
          filters={filters}
          lists={lists}
          activeList={activeList}
          myPubkey={identity?.publicKey || ''}
          onChange={setFilters}
          onOpenLists={() => setListsOpen(true)}
          onOpenIdentity={() => setIdentityOpen(true)}
        />
      )}

      {mode.kind === 'pinning' && (
        <>
          <div class="crosshair-overlay" aria-hidden="true">
            <div class="crosshair-pin">
              <div class="crosshair-head">
                <div class="crosshair-dot" />
              </div>
              <div class="crosshair-shadow" />
            </div>
          </div>

          <div class="pin-confirm-bar">
            <div class="pin-confirm-meta">
              <span>
                <strong>Move map onto exact tree trunk</strong>
              </span>
              <span>
                {centerCoords.lat.toFixed(5)}, {centerCoords.lng.toFixed(5)}
                {gpsAccuracyM != null ? ` (±${Math.round(gpsAccuracyM)}m)` : ''}
              </span>
            </div>
            <div class="pin-confirm-actions">
              <button
                type="button"
                class="btn-secondary"
                onClick={() => {
                  stopGpsWatch();
                  setMode({ kind: 'browse' });
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                class="btn-secondary"
                onClick={() => requestHighAccuracyGps(18)}
                title="Re-center on GPS"
              >
                <IconCrosshair size={16} />
                <span>{locating ? 'Locating…' : 'GPS'}</span>
              </button>
              <button
                type="button"
                class="btn-primary btn-grow"
                onClick={() => {
                  stopGpsWatch();
                  const c = mapRef.current?.getCenter() || centerCoords;
                  setMode({ kind: 'form', coords: c, editingTree: mode.editingTree });
                }}
              >
                Place Here
              </button>
            </div>
          </div>
        </>
      )}

      {mode.kind === 'browse' && (
        <div class="bottom-dock">
          <button
            type="button"
            class="dock-pill"
            onClick={() => {
              setMode({ kind: 'directory' });
              refreshDirectory(filters);
            }}
          >
            <IconLayers size={16} />
            <span>{activeList && activeList.list_id !== 'public' ? activeList.name : 'Trees'}</span>
          </button>

          <div class="dock-right">
            <button
              type="button"
              class="dock-circle"
              aria-label="Center on my location"
              title="Center on my location"
              onClick={() => requestHighAccuracyGps(16)}
            >
              <IconCrosshair size={18} />
            </button>
            {activeList && activeList.can_write === false ? (
              <button
                type="button"
                class="dock-pill"
                title="You have read-only access on this list"
                onClick={() => setListsOpen(true)}
              >
                <IconLock size={15} />
                <span>Read-only</span>
              </button>
            ) : (
              <button type="button" class="dock-add" onClick={startAddTree}>
                <IconPlus size={17} />
                <span>Add</span>
              </button>
            )}
          </div>
        </div>
      )}

      {mode.kind === 'directory' && (
        <DirectorySheet
          items={directoryItems}
          total={directoryTotal}
          loading={directoryLoading}
          activeList={activeList}
          onOpenLists={() => setListsOpen(true)}
          onSelect={(tree) => openTreeDetail(tree.tree_id)}
          onClose={() => setMode({ kind: 'browse' })}
        />
      )}

      {mode.kind === 'form' && identity && (
        <AddTreeSheet
          identity={identity}
          coords={mode.coords}
          gpsAccuracyM={gpsAccuracyM}
          activeList={activeList}
          activeListKey={activeListKey}
          editingTree={mode.editingTree}
          onSnapCoords={(lat, lng) => {
            mapRef.current?.flyTo(lng, lat, 18);
            setMode({ kind: 'form', coords: { lat, lng }, editingTree: mode.editingTree });
            showToast('Pin snapped to photo GPS.');
          }}
          onSuccess={(treeId, action) => {
            showToast(action === 'created' ? 'Tree published to Saito!' : 'Tree edit saved!');
            refreshListsForIdentity(identity);
            refreshMapData();
            openTreeDetail(treeId);
          }}
          onClose={() => setMode({ kind: 'browse' })}
        />
      )}

      {mode.kind === 'detail' && identity && (
        <TreeDetailSheet
          tree={mode.tree}
          identity={identity}
          listKey={listKeys[mode.tree.list_id] || null}
          canEdit={(() => {
            const isAuthor = mode.tree.original_author === identity.publicKey;
            if (mode.tree.list_id === 'public') return isAuthor;
            const list = lists.find((l) => l.list_id === mode.tree.list_id);
            if (!list) return isAuthor;
            if (list.owner_pubkey === identity.publicKey) return true;
            if (!list.can_write) return false;
            const wMode =
              list.write_policy?.mode || (list.visibility === 'private_e2e' ? 'allowlist' : 'owner_only');
            if (wMode === 'open' || wMode === 'nft_holders') return isAuthor;
            return true;
          })()}
          onEdit={(tree) => {
            if (tree.lat != null && tree.lng != null) {
              mapRef.current?.flyTo(tree.lng, tree.lat, 18);
            }
            setMode({ kind: 'pinning', editingTree: tree });
          }}
          onDeleted={() => {
            showToast('Tree removed from map.');
            setMode({ kind: 'browse' });
            refreshListsForIdentity(identity);
            refreshMapData();
          }}
          onFilterAuthor={(author) => {
            setFilters((f) => ({ ...f, author }));
            setMode({ kind: 'directory' });
          }}
          onFilterTag={(tag) => {
            setFilters((f) => ({ ...f, tag }));
            setMode({ kind: 'directory' });
          }}
          onClose={() => setMode({ kind: 'browse' })}
        />
      )}

      {listsOpen && identity && (
        <ListsModal
          identity={identity}
          lists={lists}
          activeListId={filters.list}
          onSelectList={(listId) => setFilters((f) => ({ ...f, list: listId }))}
          onListsChanged={(selectId) => {
            refreshListsForIdentity(identity);
            if (selectId) setFilters((f) => ({ ...f, list: selectId }));
          }}
          onClose={() => setListsOpen(false)}
        />
      )}

      {identityOpen && identity && (
        <IdentityModal
          identity={identity}
          profile={profile}
          isAdmin={isAdmin}
          onProfileUpdated={(next) => {
            setProfile(next);
            refreshMapData();
            if (mode.kind === 'directory') refreshDirectory();
          }}
          onIdentityRestored={(next) => {
            setIdentity(next);
            refreshListsForIdentity(next);
            fetchProfile(next.publicKey).then(setProfile).catch(() => {});
            fetchAdminStatus(next.publicKey)
              .then((st) => setIsAdmin(Boolean(st.isAdmin)))
              .catch(() => {});
            showToast('Device key restored.');
          }}
          onFilterMine={() => {
            setFilters((f) => ({ ...f, author: identity.publicKey }));
            setMode({ kind: 'directory' });
          }}
          onOpenAdmin={() => setAdminOpen(true)}
          onClose={() => setIdentityOpen(false)}
        />
      )}

      {adminOpen && identity && (
        <AdminModal
          identity={identity}
          onModerationChanged={() => {
            refreshMapData();
            if (mode.kind === 'directory') refreshDirectory();
          }}
          onClose={() => {
            setAdminOpen(false);
            if (window.location.hash === '#admin') {
              history.replaceState(null, '', window.location.pathname + window.location.search);
            }
          }}
        />
      )}

      {toast && <div class="toast" role="status">{toast}</div>}
    </div>
  );
}
