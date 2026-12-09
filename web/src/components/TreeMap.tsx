import { useEffect, useRef } from 'preact/hooks';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { TreeGeoJsonCollection } from '../lib/types';

export interface MapHandle {
  flyTo: (lng: number, lat: number, zoom?: number) => void;
  getCenter: () => { lat: number; lng: number } | null;
  getBbox: () => [number, number, number, number] | null;
  setUserLocation: (lng: number, lat: number, accuracyM: number | null) => void;
}

interface TreeMapProps {
  geojson: TreeGeoJsonCollection;
  onViewportChange: (bbox: [number, number, number, number], center: { lat: number; lng: number }) => void;
  onSelectTree: (treeId: string) => void;
  mapRef: { current: MapHandle | null };
}

const OPENFREEMAP_STYLE = 'https://tiles.openfreemap.org/styles/liberty';
const TREE_SOURCE_ID = 'entmoot-trees';
const USER_SOURCE_ID = 'entmoot-user-gps';
const ACCURACY_SOURCE_ID = 'entmoot-gps-accuracy';

function makeAccuracyRing(lat: number, lng: number, radiusM: number): GeoJSON.Feature<GeoJSON.Polygon> {
  const steps = 40;
  const ring: [number, number][] = [];
  const latDeg = radiusM / 111_320;
  const lngDeg = radiusM / (111_320 * Math.max(0.1, Math.cos((lat * Math.PI) / 180)));
  for (let i = 0; i <= steps; i++) {
    const theta = (i / steps) * 2 * Math.PI;
    ring.push([lng + lngDeg * Math.cos(theta), lat + latDeg * Math.sin(theta)]);
  }
  return {
    type: 'Feature',
    geometry: { type: 'Polygon', coordinates: [ring] },
    properties: {}
  };
}

export function TreeMap({ geojson, onViewportChange, onSelectTree, mapRef }: TreeMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapInstanceRef = useRef<maplibregl.Map | null>(null);
  const latestOnViewport = useRef(onViewportChange);
  const latestOnSelect = useRef(onSelectTree);

  latestOnViewport.current = onViewportChange;
  latestOnSelect.current = onSelectTree;

  useEffect(() => {
    if (!containerRef.current) return;

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: OPENFREEMAP_STYLE,
      center: [-122.45, 37.765],
      zoom: 12,
      attributionControl: { compact: true }
    });

    mapInstanceRef.current = map;

    const emitViewport = () => {
      const bounds = map.getBounds();
      const center = map.getCenter();
      latestOnViewport.current(
        [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()],
        { lat: center.lat, lng: center.lng }
      );
    };

    map.on('load', () => {
      map.addSource(TREE_SOURCE_ID, {
        type: 'geojson',
        data: geojson,
        cluster: true,
        clusterMaxZoom: 14,
        clusterRadius: 48
      });

      map.addSource(USER_SOURCE_ID, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
      });

      map.addSource(ACCURACY_SOURCE_ID, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
      });

      // GPS accuracy radius ring under dense tree canopies
      map.addLayer({
        id: 'user-gps-accuracy-fill',
        type: 'fill',
        source: ACCURACY_SOURCE_ID,
        paint: {
          'fill-color': '#2563eb',
          'fill-opacity': 0.1
        }
      });

      map.addLayer({
        id: 'user-gps-accuracy-line',
        type: 'line',
        source: ACCURACY_SOURCE_ID,
        paint: {
          'line-color': '#2563eb',
          'line-width': 1.5,
          'line-opacity': 0.35
        }
      });

      map.addLayer({
        id: 'user-gps-dot',
        type: 'circle',
        source: USER_SOURCE_ID,
        paint: {
          'circle-radius': 7,
          'circle-color': '#2563eb',
          'circle-stroke-width': 2.5,
          'circle-stroke-color': '#ffffff'
        }
      });

      // GPU cluster circles
      map.addLayer({
        id: 'tree-clusters',
        type: 'circle',
        source: TREE_SOURCE_ID,
        filter: ['has', 'point_count'],
        paint: {
          'circle-color': [
            'step',
            ['get', 'point_count'],
            '#2d6a4f',
            20,
            '#1b4332',
            100,
            '#122c21'
          ],
          'circle-radius': ['step', ['get', 'point_count'], 18, 20, 23, 100, 28],
          'circle-stroke-width': 2.5,
          'circle-stroke-color': '#ffffff'
        }
      });

      map.addLayer({
        id: 'tree-cluster-count',
        type: 'symbol',
        source: TREE_SOURCE_ID,
        filter: ['has', 'point_count'],
        layout: {
          'text-field': ['get', 'point_count_abbreviated'],
          'text-size': 13
        },
        paint: {
          'text-color': '#ffffff'
        }
      });

      // Individual tree & grove markers color-coded by list visibility
      map.addLayer({
        id: 'tree-points',
        type: 'circle',
        source: TREE_SOURCE_ID,
        filter: ['!', ['has', 'point_count']],
        paint: {
          'circle-radius': ['case', ['>', ['coalesce', ['get', 'quantity'], 1], 1], 13, 9],
          'circle-color': [
            'match',
            ['get', 'visibility'],
            'private_e2e',
            '#5b4696',
            'nft_gated',
            '#9c5a1a',
            'curated',
            '#1d6f67',
            '#2f5c45'
          ],
          'circle-stroke-width': 2.5,
          'circle-stroke-color': '#ffffff'
        }
      });

      // Quantity badge on pins representing a group / grove of trees (quantity > 1)
      map.addLayer({
        id: 'tree-group-count',
        type: 'symbol',
        source: TREE_SOURCE_ID,
        filter: ['all', ['!', ['has', 'point_count']], ['>', ['coalesce', ['get', 'quantity'], 1], 1]],
        layout: {
          'text-field': ['to-string', ['get', 'quantity']],
          'text-size': 11,
          'text-allow-overlap': true
        },
        paint: {
          'text-color': '#ffffff'
        }
      });

      map.on('click', 'tree-clusters', async (e) => {
        const features = map.queryRenderedFeatures(e.point, { layers: ['tree-clusters'] });
        const clusterId = features[0]?.properties?.cluster_id;
        if (clusterId == null) return;
        const src = map.getSource(TREE_SOURCE_ID) as maplibregl.GeoJSONSource;
        const zoom = await src.getClusterExpansionZoom(clusterId);
        const coords = (features[0].geometry as GeoJSON.Point).coordinates as [number, number];
        map.easeTo({ center: coords, zoom });
      });

      map.on('click', 'tree-points', (e) => {
        const f = e.features?.[0];
        const id = f?.properties?.tree_id;
        if (typeof id === 'string') {
          latestOnSelect.current(id);
        }
      });

      map.on('mouseenter', 'tree-clusters', () => {
        map.getCanvas().style.cursor = 'pointer';
      });
      map.on('mouseleave', 'tree-clusters', () => {
        map.getCanvas().style.cursor = '';
      });
      map.on('mouseenter', 'tree-points', () => {
        map.getCanvas().style.cursor = 'pointer';
      });
      map.on('mouseleave', 'tree-points', () => {
        map.getCanvas().style.cursor = '';
      });

      emitViewport();
    });

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    map.on('moveend', () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(emitViewport, 180);
    });

    mapRef.current = {
      flyTo(lng: number, lat: number, zoom = 16) {
        map.flyTo({ center: [lng, lat], zoom, essential: true });
      },
      getCenter() {
        const c = map.getCenter();
        return { lat: c.lat, lng: c.lng };
      },
      getBbox() {
        const b = map.getBounds();
        return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
      },
      setUserLocation(lng: number, lat: number, accuracyM: number | null) {
        const userSrc = map.getSource(USER_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
        if (userSrc) {
          userSrc.setData({
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [lng, lat] },
                properties: {}
              }
            ]
          });
        }
        const accSrc = map.getSource(ACCURACY_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
        if (accSrc) {
          accSrc.setData({
            type: 'FeatureCollection',
            features:
              accuracyM && accuracyM > 2 && accuracyM < 2000
                ? [makeAccuracyRing(lat, lng, accuracyM)]
                : []
          });
        }
      }
    };

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      mapRef.current = null;
      map.remove();
    };
  }, []);

  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map) return;
    const src = map.getSource(TREE_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
    if (src) {
      src.setData(geojson);
    }
  }, [geojson]);

  return <div ref={containerRef} class="map-container" aria-label="Interactive tree map" />;
}
