import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  fetchAdminStatus,
  fetchLists,
  fetchProfile,
  fetchTreeDetail,
  fetchTreesDirectory,
  fetchTreesGeoJson,
  subscribeEvents
} from './lib/api';
import { loadOrCreateIdentity, type LocalIdentity } from './lib/identity';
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
import { IdentityModal } from './components/IdentityModal';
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
  const [lists, setLists] = useState<TreeListInfo[]>([]);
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

  // Silent cryptographic identity + profile/admin lookup on first visit
  useEffect(() => {
    loadOrCreateIdentity()
      .then((id) => {
        setIdentity(id);
        fetchProfile(id.publicKey).then(setProfile).catch(() => {});
        fetchAdminStatus(id.publicKey)
          .then((st) => setIsAdmin(Boolean(st.isAdmin)))
          .catch(() => {});
      })
      .catch(console.error);
    fetchLists()
      .then((res) => setLists(res.lists))
      .catch(() => {});

    const onHash = () => {
      if (window.location.hash === '#admin') setAdminOpen(true);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const refreshMapData = useCallback(
    async (activeBbox = bboxRef.current, activeFilters = filters) => {
      if (!activeBbox) return;
      try {
        const fc = await fetchTreesGeoJson(activeBbox, activeFilters);
        setGeojson(fc);
      } catch {
        // Ignore transient offline errors
      }
    },
    [filters]
  );

  const refreshDirectory = useCallback(
    async (activeFilters = filters) => {
      setDirectoryLoading(true);
      try {
        const res = await fetchTreesDirectory(activeFilters, 100, 0);
        setDirectoryItems(res.items);
        setDirectoryTotal(res.total);
      } catch {
        // ignore
      } finally {
        setDirectoryLoading(false);
      }
    },
    [filters]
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
  const sseRefreshRef = useRef({ refreshMapData, refreshDirectory, modeKind: mode.kind });
  sseRefreshRef.current = { refreshMapData, refreshDirectory, modeKind: mode.kind };

  // Live SSE updates from headless Saito node
  useEffect(() => {
    return subscribeEvents(filters.list, () => {
      sseRefreshRef.current.refreshMapData();
      fetchLists()
        .then((res) => setLists(res.lists))
        .catch(() => {});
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
        setMode({ kind: 'detail', tree: res.tree });
        if (res.tree.lat != null && res.tree.lng != null) {
          mapRef.current?.flyTo(res.tree.lng, res.tree.lat, 16);
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Could not load tree');
      }
    },
    [showToast]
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
          myPubkey={identity?.publicKey || ''}
          onChange={setFilters}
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
                {locating ? 'GPS…' : '◎ GPS'}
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
                Place Tree Here
              </button>
            </div>
          </div>
        </>
      )}

      {mode.kind === 'browse' && (
        <div class="map-controls">
          <button
            type="button"
            class="fab-secondary"
            aria-label="Center on my location"
            onClick={() => requestHighAccuracyGps(16)}
          >
            {locating ? 'Locating…' : '◎'}
          </button>
          <button
            type="button"
            class="fab-secondary"
            onClick={() => {
              setMode({ kind: 'directory' });
              refreshDirectory(filters);
            }}
          >
            ☰ List
          </button>
          <button type="button" class="fab-primary" onClick={startAddTree}>
            ＋ Add Tree
          </button>
        </div>
      )}

      {mode.kind === 'directory' && (
        <DirectorySheet
          items={directoryItems}
          total={directoryTotal}
          loading={directoryLoading}
          onSelect={(tree) => openTreeDetail(tree.tree_id)}
          onClose={() => setMode({ kind: 'browse' })}
        />
      )}

      {mode.kind === 'form' && identity && (
        <AddTreeSheet
          identity={identity}
          coords={mode.coords}
          gpsAccuracyM={gpsAccuracyM}
          listId={filters.list}
          editingTree={mode.editingTree}
          onSnapCoords={(lat, lng) => {
            mapRef.current?.flyTo(lng, lat, 18);
            setMode({ kind: 'form', coords: { lat, lng }, editingTree: mode.editingTree });
            showToast('Pin snapped to photo GPS.');
          }}
          onSuccess={(treeId, action) => {
            showToast(action === 'created' ? 'Tree published to Saito!' : 'Tree edit saved!');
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
          onEdit={(tree) => {
            if (tree.lat != null && tree.lng != null) {
              mapRef.current?.flyTo(tree.lng, tree.lat, 18);
            }
            setMode({ kind: 'pinning', editingTree: tree });
          }}
          onDeleted={() => {
            showToast('Tree removed from map.');
            setMode({ kind: 'browse' });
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
