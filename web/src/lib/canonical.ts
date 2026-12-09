/**
 * Deterministic JSON serialization with lexicographically sorted object keys.
 * Byte-for-byte identical to mod/entmoot/lib/schema.js::canonicalJson and saito-core.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('canonicalJson cannot serialize non-finite numbers');
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const v = obj[key];
      if (v === undefined) {
        throw new TypeError(`canonicalJson encountered undefined property: ${key}`);
      }
      parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TypeError(`canonicalJson unsupported type: ${t}`);
}

/**
 * RFC 9562 UUIDv7 generator using browser crypto.getRandomValues (zero dependencies).
 */
export function uuidv7(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);

  const ms = BigInt(Date.now());
  bytes[0] = Number((ms >> 40n) & 0xffn);
  bytes[1] = Number((ms >> 32n) & 0xffn);
  bytes[2] = Number((ms >> 24n) & 0xffn);
  bytes[3] = Number((ms >> 16n) & 0xffn);
  bytes[4] = Number((ms >> 8n) & 0xffn);
  bytes[5] = Number(ms & 0xffn);

  // Version 7
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  // RFC 4122 variant 10xx
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const ALLOWED_TAGS = [
  { id: 'ert', label: 'ERT' },
  { id: 'common', label: 'Common' },
  { id: 'occasional', label: 'Occasional' }
] as const;

export type AllowedTagId = (typeof ALLOWED_TAGS)[number]['id'];

const ALLOWED_TAG_SET = new Set<string>(ALLOWED_TAGS.map((t) => t.id));

export function formatTagLabel(tag: string): string {
  const lower = String(tag || '').toLowerCase();
  const found = ALLOWED_TAGS.find((t) => t.id === lower);
  return found ? found.label : tag;
}

export function normalizeTags(raw: string | string[]): string[] {
  const parts = Array.isArray(raw) ? raw : raw.split(/[,\s]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of parts) {
    let cleaned = String(piece || '').trim().toLowerCase();
    if (cleaned === 'occassional') cleaned = 'occasional';
    if (ALLOWED_TAG_SET.has(cleaned) && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}
