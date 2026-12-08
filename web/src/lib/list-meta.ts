export interface ListVisibilityMeta {
  icon: string;
  label: string;
  shortBadge: string;
  summary: string;
  postingNotice: string;
  pinColor: string;
  badgeBg: string;
  badgeColor: string;
}

export const LIST_VISIBILITY_META: Record<string, ListVisibilityMeta> = {
  public: {
    icon: '🌍',
    label: 'Public Map',
    shortBadge: 'Public',
    summary: 'Visible to everyone on the map; anyone can add new trees.',
    postingNotice: 'Visible to everyone on the Public Map.',
    pinColor: '#2d6a4f',
    badgeBg: '#d8f3dc',
    badgeColor: '#163729'
  },
  private_e2e: {
    icon: '🔒',
    label: 'Private (Encrypted)',
    shortBadge: 'Private · Encrypted',
    summary:
      "Only you and people you invite can read these trees or their locations — even the server can't see them.",
    postingNotice: 'Encrypted on your device — coordinates & notes stay hidden from the server.',
    pinColor: '#6d28d9',
    badgeBg: '#ede9fe',
    badgeColor: '#4c1d95'
  },
  nft_gated: {
    icon: '🎟️',
    label: 'Club (Pass-Gated)',
    shortBadge: 'Club · Pass-Gated',
    summary:
      'Anyone holding a transferable pass NFT can unlock this list (note: readable by the host server).',
    postingNotice: 'Visible to Club pass holders (readable by the host server).',
    pinColor: '#b45309',
    badgeBg: '#fef3c7',
    badgeColor: '#78350f'
  },
  curated: {
    icon: '🛡️',
    label: 'Curated Public',
    shortBadge: 'Curated Public',
    summary: 'Visible to everyone on the map; only approved mappers can add or edit.',
    postingNotice: 'Published publicly on this curated map layer.',
    pinColor: '#0f766e',
    badgeBg: '#ccfbf1',
    badgeColor: '#134e4a'
  }
};

export function getListMeta(visibility?: string): ListVisibilityMeta {
  return LIST_VISIBILITY_META[visibility || 'public'] || LIST_VISIBILITY_META.public;
}
