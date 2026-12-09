export interface TreePhoto {
  sha256: string;
  thumb_sha256: string;
  w: number;
  h: number;
  mime: 'image/webp' | 'image/jpeg' | 'image/png';
}

export interface TreeAttrs {
  dbh_cm?: number | null;
  height_m?: number | null;
  health?: 'excellent' | 'good' | 'fair' | 'poor' | 'dead' | string;
  flowering?: boolean;
  fruiting?: boolean;
  update_note?: string | null;
  planted_year?: number | null;
  [key: string]: unknown;
}

export interface TreePayload {
  lat: number;
  lng: number;
  gps_accuracy_m: number | null;
  name: string | null;
  species_common: string | null;
  species_scientific: string | null;
  description: string | null;
  attrs: TreeAttrs;
  photos: TreePhoto[];
  tags: string[];
}

export interface TreeRevisionSnapshot {
  name?: string | null;
  species_common?: string | null;
  species_scientific?: string | null;
  attrs?: TreeAttrs;
  encrypted_payload?: unknown;
}

export interface TreeRevision {
  rev: number;
  request: 'tree_upsert' | 'tree_delete';
  sig: string;
  prev_sig: string | null;
  author_pubkey: string;
  author_handle?: string | null;
  tx_sig: string | null;
  confirmed_block?: number | null;
  ts: number;
  indexed_at: number;
  snapshot?: TreeRevisionSnapshot | null;
}

export interface TreeRecord {
  tree_id: string;
  list_id: string;
  visibility: 'public' | 'private_e2e' | 'nft_gated' | 'curated';
  original_author: string;
  author_pubkey: string;
  author_handle: string | null;
  author_display_name: string | null;
  rev: number;
  tip_sig: string;
  lat: number | null;
  lng: number | null;
  name: string | null;
  species_common: string | null;
  species_scientific: string | null;
  description: string | null;
  payload: TreePayload;
  access_hash: string | null;
  created_at: number;
  updated_at: number;
  deleted?: boolean;
  revisions?: TreeRevision[];
}

export interface ListMemberEntry {
  pubkey: string;
  role: 'owner' | 'editor' | 'reader';
  wrapped_key: string;
  iv: string;
}

export interface TreeListInfo {
  list_id: string;
  rev?: number;
  tip_sig?: string | null;
  visibility: 'public' | 'private_e2e' | 'nft_gated' | 'curated' | string;
  name: string;
  description: string | null;
  owner_pubkey: string;
  write_policy?: { mode: 'open' | 'owner_only' | 'allowlist' | 'nft_holders'; writers?: string[] };
  nft_gate?: { type: string; creator: string; nft_id?: string | null } | null;
  access_hash?: string | null;
  key_epoch?: number;
  members?: ListMemberEntry[];
  my_role?: 'owner' | 'editor' | 'reader';
  my_wrapped_key?: { wrapped_key: string; iv: string } | null;
  pass_holders?: Array<{ pubkey: string; handle: string | null; quantity: string; updated_at: number }>;
  has_access?: boolean;
  can_write?: boolean;
  updated_at: number;
  tree_count: number;
}

export type SortMode = 'newest' | 'oldest' | 'author' | 'name' | 'species';

export interface QueryFilters {
  list: string;
  q: string;
  author: string;
  tag: string;
  sort: SortMode;
  order: 'asc' | 'desc';
}

export interface TreeGeoJsonFeature {
  type: 'Feature';
  id: string;
  geometry: {
    type: 'Point';
    coordinates: [number, number];
  };
  properties: {
    tree_id: string;
    list_id: string;
    visibility: string;
    rev: number;
    tip_sig: string;
    name: string | null;
    species_common: string | null;
    species_scientific: string | null;
    description: string | null;
    author_pubkey: string;
    author_handle: string | null;
    author_display_name: string | null;
    tags: string[];
    photos: TreePhoto[];
    attrs: TreeAttrs;
    created_at: number;
    updated_at: number;
  };
}

export interface TreeGeoJsonCollection {
  type: 'FeatureCollection';
  meta?: { total: number; limit: number; offset: number };
  features: TreeGeoJsonFeature[];
}

export interface SpeciesSuggestion {
  species_common: string | null;
  species_scientific: string | null;
  count: number;
}

export interface UserProfile {
  nft_id: string;
  handle: string;
  display_name: string | null;
  bio: string | null;
  avatar_sha256: string | null;
  owner_pubkey: string;
  rev: number;
  tip_sig: string;
  updated_at: number;
  utxo_backed: boolean;
}

export interface AdminStatus {
  ok: true;
  configured: boolean;
  localhostOnly: boolean;
  isAdmin: boolean;
}

export interface AdminOverview {
  ok: true;
  node: {
    publicKey: string;
    balanceNolan: string;
    peerCount: number;
    latestBlockId: number;
    uptimeSec: number;
  };
  memory: {
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
  };
  storage: {
    dbBytes: number;
    mediaFiles: number;
    mediaBytes: number;
  };
  stats: {
    trees: number;
    hiddenTrees: number;
    revisions: number;
    lists: number;
    profiles: number;
    trackedNfts: number;
  };
  config: {
    powDefaultMaxNumber: number;
    powMaxPerPubkeyPerWindow: number;
    localhostOnly: boolean;
    adminCount: number;
  };
}

export interface ModerationQueueItem {
  tree_id: string;
  list_id: string;
  name: string | null;
  species_com: string | null;
  species_sci: string | null;
  original_author: string;
  author_handle: string | null;
  rev: number;
  deleted: boolean;
  mod_hidden: boolean;
  updated_at: number;
}
