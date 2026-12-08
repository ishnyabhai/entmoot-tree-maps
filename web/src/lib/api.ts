import { solvePowChallenge, type PowChallenge } from './pow';
import type {
  QueryFilters,
  TreeGeoJsonCollection,
  TreeListInfo,
  TreeRecord
} from './types';

const API_BASE = '/api/entmoot';

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok) {
    throw new Error(data?.error || `Request failed (${res.status})`);
  }
  return data as T;
}

function buildQueryParams(filters: Partial<QueryFilters>, extra?: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams();
  if (filters.list) sp.set('list', filters.list);
  if (filters.q?.trim()) sp.set('q', filters.q.trim());
  if (filters.author?.trim()) sp.set('author', filters.author.trim());
  if (filters.tag?.trim()) sp.set('tag', filters.tag.trim());
  if (filters.sort) sp.set('sort', filters.sort);
  if (filters.order) sp.set('order', filters.order);
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined && v !== '') sp.set(k, String(v));
    }
  }
  return sp.toString();
}

export function fetchTreesGeoJson(
  bbox: [number, number, number, number],
  filters: Partial<QueryFilters>
): Promise<TreeGeoJsonCollection> {
  const qs = buildQueryParams(filters, {
    bbox: bbox.map((n) => n.toFixed(6)).join(','),
    format: 'geojson',
    limit: 500
  });
  return apiJson<TreeGeoJsonCollection>(`${API_BASE}/trees?${qs}`);
}

export function fetchTreesDirectory(
  filters: Partial<QueryFilters>,
  limit = 100,
  offset = 0
): Promise<{ ok: true; total: number; limit: number; offset: number; items: TreeRecord[] }> {
  const qs = buildQueryParams(filters, { format: 'json', limit, offset });
  return apiJson(`${API_BASE}/trees?${qs}`);
}

export function fetchTreeDetail(treeId: string): Promise<{ ok: true; tree: TreeRecord }> {
  return apiJson(`${API_BASE}/trees/${encodeURIComponent(treeId)}`);
}

export function fetchLists(): Promise<{ ok: true; lists: TreeListInfo[] }> {
  return apiJson(`${API_BASE}/lists`);
}

export async function uploadMediaBlob(
  bytes: Uint8Array,
  mime: string,
  sha256: string
): Promise<{ ok: true; sha256: string; url: string }> {
  return apiJson(`${API_BASE}/media`, {
    method: 'POST',
    headers: {
      'Content-Type': mime,
      'X-Content-Sha256': sha256
    },
    body: bytes as BodyInit
  });
}

export async function submitSignedEnvelope(envelope: Record<string, unknown>): Promise<{
  ok: true;
  status: string;
  tree_id?: string;
  rev?: number;
  tx_sig?: string;
}> {
  const challenge = await apiJson<PowChallenge>(`${API_BASE}/challenge`);
  const pow = await solvePowChallenge(challenge);
  return apiJson(`${API_BASE}/tx`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ envelope, pow })
  });
}

export function mediaUrl(sha256: string): string {
  return `${API_BASE}/media/${sha256}`;
}

export function subscribeEvents(
  listId: string,
  onChange: () => void
): () => void {
  const es = new EventSource(`${API_BASE}/events?list=${encodeURIComponent(listId)}`);
  const handler = () => onChange();
  es.addEventListener('tree_upsert', handler);
  es.addEventListener('tree_delete', handler);
  es.addEventListener('list_upsert', handler);
  return () => es.close();
}
