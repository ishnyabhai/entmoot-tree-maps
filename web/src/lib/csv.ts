import type { TreeRecord } from './types';

function escapeCsvCell(val: unknown): string {
  if (val === null || val === undefined) return '';
  let str = String(val);
  // Protect spreadsheets from formula injection without corrupting negative coordinates
  if (/^[=+@\t\r]/.test(str) || (/^-/.test(str) && !/^-\d+(\.\d+)?$/.test(str))) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

const CSV_HEADERS = [
  'tree_id',
  'name',
  'species_common',
  'species_scientific',
  'quantity',
  'lat',
  'lng',
  'gps_accuracy_m',
  'health',
  'fruiting',
  'dbh_cm',
  'height_m',
  'tags',
  'description',
  'author',
  'list_id',
  'visibility',
  'rev',
  'created_at',
  'updated_at',
  'photo_hashes'
];

export function getTreeQuantity(tree: { payload?: { attrs?: { quantity?: unknown } } }): number {
  const q = Number(tree.payload?.attrs?.quantity);
  return Number.isInteger(q) && q > 1 ? q : 1;
}

export function treesToCsv(items: TreeRecord[]): string {
  const rows = [CSV_HEADERS.join(',')];
  for (const t of items) {
    const payload = t.payload || ({} as TreeRecord['payload']);
    const attrs = payload.attrs || {};
    const qty = getTreeQuantity(t);
    const author = t.author_handle ? `@${t.author_handle}` : t.original_author || '';
    const tags = Array.isArray(payload.tags) ? payload.tags.join('; ') : '';
    const photoHashes = Array.isArray(payload.photos)
      ? payload.photos.map((p) => p.sha256).filter(Boolean).join('; ')
      : '';

    const line = [
      t.tree_id,
      t.name || '',
      t.species_common || '',
      t.species_scientific || '',
      qty,
      t.lat != null ? t.lat : '',
      t.lng != null ? t.lng : '',
      payload.gps_accuracy_m != null ? payload.gps_accuracy_m : '',
      attrs.health || '',
      attrs.fruiting ? 'true' : '',
      attrs.dbh_cm != null ? attrs.dbh_cm : '',
      attrs.height_m != null ? attrs.height_m : '',
      tags,
      t.description || '',
      author,
      t.list_id || '',
      t.visibility || '',
      t.rev != null ? t.rev : '',
      t.created_at ? new Date(t.created_at).toISOString() : '',
      t.updated_at ? new Date(t.updated_at).toISOString() : '',
      photoHashes
    ].map(escapeCsvCell);

    rows.push(line.join(','));
  }
  return rows.join('\r\n') + '\r\n';
}

export function slugifyFilename(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'trees'
  );
}

export function downloadTreesCsv(items: TreeRecord[], label: string): void {
  const csv = treesToCsv(items);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const dateStr = new Date().toISOString().slice(0, 10);
  const a = document.createElement('a');
  a.href = url;
  a.download = `entmoot-${slugifyFilename(label)}-${dateStr}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}
