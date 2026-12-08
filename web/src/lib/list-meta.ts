import type { TreeListInfo } from './types';

export interface ListVisibilityMeta {
  icon: string;
  label: string;
  shortBadge: string;
  readLabel: string;
  summary: string;
  postingNotice: string;
  pinColor: string;
  badgeBg: string;
  badgeColor: string;
}

export const LIST_VISIBILITY_META: Record<string, ListVisibilityMeta> = {
  public: {
    icon: '',
    label: 'Public Map',
    shortBadge: 'Public',
    readLabel: 'Everyone',
    summary: 'Visible to everyone on the map.',
    postingNotice: 'Visible to everyone on the Public Map.',
    pinColor: '#2f5c45',
    badgeBg: '#ebf2ec',
    badgeColor: '#183024'
  },
  private_e2e: {
    icon: '',
    label: 'Invited Only (Encrypted)',
    shortBadge: 'Private · Encrypted',
    readLabel: 'Invited only',
    summary:
      "Only you and people you invite can read these trees or their locations — even the server can't see them.",
    postingNotice: 'Encrypted on your device — coordinates & notes stay hidden from the server.',
    pinColor: '#5b4696',
    badgeBg: '#f1eef9',
    badgeColor: '#3b2b6b'
  },
  nft_gated: {
    icon: '',
    label: 'Club Pass Holders',
    shortBadge: 'Club · Pass-Gated',
    readLabel: 'Pass holders',
    summary:
      'Anyone holding a transferable pass NFT can view this list (note: readable by the host server).',
    postingNotice: 'Visible to Club pass holders (readable by the host server).',
    pinColor: '#9c5a1a',
    badgeBg: '#f9f2e6',
    badgeColor: '#6b3c0f'
  },
  curated: {
    icon: '',
    label: 'Everyone (Public Layer)',
    shortBadge: 'Public Layer',
    readLabel: 'Everyone',
    summary: 'Visible to everyone on the map with your chosen write permissions.',
    postingNotice: 'Published publicly on this map layer.',
    pinColor: '#1d6f67',
    badgeBg: '#eaf4f2',
    badgeColor: '#134944'
  }
};

export function getListMeta(visibility?: string): ListVisibilityMeta {
  return LIST_VISIBILITY_META[visibility || 'public'] || LIST_VISIBILITY_META.public;
}

export function getWriteAccessSummary(list: TreeListInfo): string {
  if (list.list_id === 'public') return 'Anyone can add';
  const mode = list.write_policy?.mode;
  if (list.visibility === 'private_e2e') {
    if (mode === 'open') return 'All members can add';
    if (mode === 'owner_only') return 'Owner only';
    return 'Invited editors';
  }
  if (mode === 'open') return 'Anyone can add';
  if (mode === 'nft_holders') return 'Pass holders can add';
  if (mode === 'allowlist') {
    const count = list.write_policy?.writers?.length || 0;
    return count > 0 ? `Approved editors (${count})` : 'Approved editors';
  }
  return 'Owner only';
}
