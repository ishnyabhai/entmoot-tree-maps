interface IconProps {
  size?: number;
}

const base = (size: number) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.7,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true
});

export function IconSearch({ size = 18 }: IconProps) {
  return (
    <svg {...base(size)}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

export function IconSliders({ size = 18 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </svg>
  );
}

export function IconUser({ size = 18 }: IconProps) {
  return (
    <svg {...base(size)}>
      <circle cx="12" cy="8" r="3.5" />
      <path d="M5 19.5c1.5-3.2 4-4.5 7-4.5s5.5 1.3 7 4.5" />
    </svg>
  );
}

export function IconPlus({ size = 18 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

export function IconClose({ size = 16 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

export function IconCrosshair({ size = 18 }: IconProps) {
  return (
    <svg {...base(size)}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 3v3M12 18v3M3 12h3M18 12h3" />
    </svg>
  );
}

export function IconLayers({ size = 17 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="m12 4 8 4.5-8 4.5-8-4.5Z" />
      <path d="m4 13 8 4.5 8-4.5" />
    </svg>
  );
}

export function IconLock({ size = 15 }: IconProps) {
  return (
    <svg {...base(size)}>
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </svg>
  );
}

export function IconGlobe({ size = 15 }: IconProps) {
  return (
    <svg {...base(size)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M3.6 9h16.8M3.6 15h16.8M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18" />
    </svg>
  );
}

export function IconTicket({ size = 15 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="M4 8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4Z" />
    </svg>
  );
}

export function IconShield({ size = 15 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="M12 3 5 6v6c0 4.5 3 7.5 7 9 4-1.5 7-4.5 7-9V6Z" />
    </svg>
  );
}

export function IconCamera({ size = 17 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="M4 8a2 2 0 0 1 2-2h2l1.5-2h5L16 6h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z" />
      <circle cx="12" cy="12.5" r="3" />
    </svg>
  );
}

export function IconLeaf({ size = 18 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="M6 19C6 10 12 5 20 4c-1 8-6 14-14 15Z" />
      <path d="M6 19c2-4 5-7 9-9" />
    </svg>
  );
}

export function IconChevron({ size = 15 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function IconShare({ size = 16 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="M12 3v12" />
      <path d="m7 8 5-5 5 5" />
      <path d="M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4" />
    </svg>
  );
}

export function IconCloudOff({ size = 15 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="M2 2l20 20" />
      <path d="M7 18h10a4 4 0 0 0 1-7.87A5.5 5.5 0 0 0 8.2 7.2" />
      <path d="M5.5 10.2A4 4 0 0 0 7 18" />
    </svg>
  );
}

export function IconDownload({ size = 16 }: IconProps) {
  return (
    <svg {...base(size)}>
      <path d="M12 4v11" />
      <path d="m7 11 5 5 5-5" />
      <path d="M5 19h14" />
    </svg>
  );
}

export function ListVisibilityIcon({ visibility, size = 15 }: { visibility?: string; size?: number }) {
  if (visibility === 'private_e2e') return <IconLock size={size} />;
  if (visibility === 'nft_gated') return <IconTicket size={size} />;
  if (visibility === 'curated') return <IconShield size={size} />;
  return <IconGlobe size={size} />;
}
