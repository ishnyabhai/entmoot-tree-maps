import { solvePowChallenge, type PowChallenge } from './pow';
import type {
  AdminOverview,
  AdminStatus,
  ModerationQueueItem,
  QueryFilters,
  SpeciesSuggestion,
  TreeGeoJsonCollection,
  TreeListInfo,
  TreeRecord,
  UserProfile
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
  filters: Partial<QueryFilters>,
  viewerPubkey?: string
): Promise<TreeGeoJsonCollection> {
  const qs = buildQueryParams(filters, {
    bbox: bbox.map((n) => n.toFixed(6)).join(','),
    format: 'geojson',
    limit: 500,
    viewer: viewerPubkey
  });
  return apiJson<TreeGeoJsonCollection>(`${API_BASE}/trees?${qs}`);
}

export function fetchTreesDirectory(
  filters: Partial<QueryFilters>,
  limit = 100,
  offset = 0,
  viewerPubkey?: string
): Promise<{ ok: true; total: number; limit: number; offset: number; items: TreeRecord[] }> {
  const qs = buildQueryParams(filters, { format: 'json', limit, offset, viewer: viewerPubkey });
  return apiJson(`${API_BASE}/trees?${qs}`);
}

export function fetchTreeDetail(
  treeId: string,
  viewerPubkey?: string
): Promise<{ ok: true; tree: TreeRecord }> {
  const qs = viewerPubkey ? `?viewer=${encodeURIComponent(viewerPubkey)}` : '';
  return apiJson(`${API_BASE}/trees/${encodeURIComponent(treeId)}${qs}`);
}

export function fetchLists(viewerPubkey?: string): Promise<{ ok: true; lists: TreeListInfo[] }> {
  const qs = viewerPubkey ? `?viewer=${encodeURIComponent(viewerPubkey)}` : '';
  return apiJson(`${API_BASE}/lists${qs}`);
}

export async function mintListPass(
  mint: { list_id: string; name: string; owner_pubkey: string; quantity: number; ts: number },
  sig: string
): Promise<{
  ok: true;
  nft_id: string;
  creator: string;
  access_script: Record<string, unknown>;
  access_hash: string;
  utxo_backed: boolean;
}> {
  const challenge = await apiJson<PowChallenge>(`${API_BASE}/challenge?scope=username`);
  const pow = await solvePowChallenge(challenge);
  return apiJson(`${API_BASE}/lists/mint-pass`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mint, sig, pow })
  });
}

export async function uploadEncryptedMediaBlob(
  bytes: Uint8Array,
  sha256: string
): Promise<{ ok: true; sha256: string; url: string }> {
  return apiJson(`${API_BASE}/media/encrypted`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Content-Sha256': sha256
    },
    body: bytes as BodyInit
  });
}

export async function fetchEncryptedMediaBytes(sha256: string): Promise<Uint8Array> {
  const res = await fetch(`${API_BASE}/media/encrypted/${encodeURIComponent(sha256)}`);
  if (!res.ok) throw new Error('Could not fetch encrypted photo');
  return new Uint8Array(await res.arrayBuffer());
}

export function fetchSpeciesSuggestions(
  q = '',
  limit = 20
): Promise<{ ok: true; items: SpeciesSuggestion[] }> {
  const sp = new URLSearchParams();
  if (q.trim()) sp.set('q', q.trim());
  sp.set('limit', String(limit));
  return apiJson(`${API_BASE}/species?${sp.toString()}`);
}

export async function fetchProfile(pubkeyOrHandle: string): Promise<UserProfile | null> {
  const res = await fetch(`${API_BASE}/profile/${encodeURIComponent(pubkeyOrHandle)}`);
  if (res.status === 404) return null;
  const data = await res.json().catch(() => null);
  return data?.ok ? (data.profile as UserProfile) : null;
}

export function checkUsernameAvailability(
  handle: string,
  excludeNftId?: string
): Promise<{ ok: true; handle: string; valid: boolean; available: boolean; reason?: string }> {
  const sp = new URLSearchParams({ handle });
  if (excludeNftId) sp.set('nft_id', excludeNftId);
  return apiJson(`${API_BASE}/username/check?${sp.toString()}`);
}

export async function claimUsernameNft(
  claim: { v: 1; author_pubkey: string; handle: string; ts: number },
  sig: string
): Promise<{ ok: true; nft_id: string; utxo_backed: boolean; mint_tx_sig: string | null }> {
  const challenge = await apiJson<PowChallenge>(`${API_BASE}/challenge?scope=username`);
  const pow = await solvePowChallenge(challenge);
  return apiJson(`${API_BASE}/username/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ claim, sig, pow })
  });
}

export function fetchAdminStatus(pubkey: string): Promise<AdminStatus> {
  return apiJson(`${API_BASE}/admin/status?pubkey=${encodeURIComponent(pubkey)}`);
}

export async function loginAdminSession(
  pubkey: string,
  signMsg: (msg: string) => string
): Promise<{ ok: true; token: string; pubkey: string; expiresAt: number }> {
  const { nonce } = await apiJson<{ ok: true; nonce: string }>(`${API_BASE}/admin/challenge`, {
    method: 'POST'
  });
  const sig = signMsg(`entmoot-admin-login|${nonce}|${pubkey}`);
  return apiJson(`${API_BASE}/admin/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pubkey, nonce, sig })
  });
}

export function fetchAdminOverview(token: string): Promise<AdminOverview> {
  return apiJson(`${API_BASE}/admin/overview`, {
    headers: { Authorization: `Bearer ${token}` }
  });
}

export function fetchAdminTrees(
  token: string,
  filter = 'all'
): Promise<{ ok: true; total: number; items: ModerationQueueItem[] }> {
  return apiJson(`${API_BASE}/admin/trees?filter=${encodeURIComponent(filter)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
}

export function moderateTarget(
  token: string,
  payload: { targetType: 'tree' | 'author'; targetId: string; hidden: boolean; reason?: string }
): Promise<{ ok: true; affected: number }> {
  return apiJson(`${API_BASE}/admin/moderate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify(payload)
  });
}

export function fetchAdminConfig(
  token: string
): Promise<{
  ok: true;
  runtime: { powDefaultMaxNumber: number; powMaxPerPubkeyPerWindow: number; localhostOnly: boolean };
  saitoOptions: Record<string, unknown>;
}> {
  return apiJson(`${API_BASE}/admin/config`, {
    headers: { Authorization: `Bearer ${token}` }
  });
}

export function updateAdminConfig(
  token: string,
  patch: { powDefaultMaxNumber?: number; powMaxPerPubkeyPerWindow?: number }
): Promise<{
  ok: true;
  runtime: { powDefaultMaxNumber: number; powMaxPerPubkeyPerWindow: number };
}> {
  return apiJson(`${API_BASE}/admin/config`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify(patch)
  });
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
  es.addEventListener('profile_update', handler);
  return () => es.close();
}
