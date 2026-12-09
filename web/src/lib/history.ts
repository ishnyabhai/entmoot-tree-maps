import { shortKey } from './identity';
import type { TreeAttrs, TreeRevision } from './types';

export interface FormattedHistoryEntry {
  rev: number;
  ts: number;
  authorLabel: string;
  confirmedBlock: number | null;
  txSig: string | null;
  changes: string[];
  note: string | null;
}

export interface TreeHistorySummary {
  lastFloweredTs: number | null;
  lastFruitedTs: number | null;
  entries: FormattedHistoryEntry[];
}

function cap(val: unknown): string {
  const s = String(val || '').trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

export function formatShortDate(ts: number): string {
  return new Date(ts).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  });
}

export function summarizeTreeHistory(revisions: TreeRevision[] = []): TreeHistorySummary {
  const sorted = [...revisions].sort((a, b) => a.rev - b.rev);
  let lastFloweredTs: number | null = null;
  let lastFruitedTs: number | null = null;
  const chronological: FormattedHistoryEntry[] = [];

  let prevAttrs: TreeAttrs | null = null;
  let prevName: string | null = null;
  let prevLocal: string | null = null;

  for (const r of sorted) {
    const authorLabel = r.author_handle ? `@${r.author_handle}` : shortKey(r.author_pubkey);
    if (r.request === 'tree_delete') {
      chronological.push({
        rev: r.rev,
        ts: r.ts,
        authorLabel,
        confirmedBlock: r.confirmed_block ?? null,
        txSig: r.tx_sig,
        changes: ['Removed from map'],
        note: null
      });
      continue;
    }

    const snap = r.snapshot;
    const attrs: TreeAttrs = snap?.attrs || {};
    const curName = snap?.name ?? null;
    const curLocal = snap?.species_common ?? null;

    if (attrs.flowering) lastFloweredTs = r.ts;
    if (attrs.fruiting) lastFruitedTs = r.ts;

    const changes: string[] = [];
    if (!prevAttrs) {
      changes.push('First mapped');
      if (attrs.health) changes.push(`Health: ${cap(attrs.health)}`);
      if (attrs.flowering) changes.push('Flowering');
      if (attrs.fruiting) changes.push('Fruiting');
    } else {
      if (attrs.health && attrs.health !== prevAttrs.health) {
        changes.push(
          prevAttrs.health
            ? `Health: ${cap(prevAttrs.health)} → ${cap(attrs.health)}`
            : `Health: ${cap(attrs.health)}`
        );
      }
      const prevFlower = Boolean(prevAttrs.flowering);
      const curFlower = Boolean(attrs.flowering);
      if (curFlower !== prevFlower) {
        changes.push(curFlower ? 'Started flowering' : 'Stopped flowering');
      }
      const prevFruit = Boolean(prevAttrs.fruiting);
      const curFruit = Boolean(attrs.fruiting);
      if (curFruit !== prevFruit) {
        changes.push(curFruit ? 'Started fruiting' : 'Stopped fruiting');
      }
      if (attrs.dbh_cm != null && attrs.dbh_cm !== prevAttrs.dbh_cm) {
        changes.push(
          prevAttrs.dbh_cm != null
            ? `Trunk DBH: ${prevAttrs.dbh_cm} → ${attrs.dbh_cm} cm`
            : `Trunk DBH: ${attrs.dbh_cm} cm`
        );
      }
      if (attrs.height_m != null && attrs.height_m !== prevAttrs.height_m) {
        changes.push(
          prevAttrs.height_m != null
            ? `Height: ${prevAttrs.height_m} → ${attrs.height_m} m`
            : `Height: ${attrs.height_m} m`
        );
      }
      if (curName !== prevName || curLocal !== prevLocal) {
        changes.push('Updated name / details');
      }
      if (changes.length === 0) {
        changes.push(attrs.update_note ? 'Observation logged' : 'Updated details');
      }
    }

    const note =
      typeof attrs.update_note === 'string' && attrs.update_note.trim()
        ? attrs.update_note.trim()
        : null;

    chronological.push({
      rev: r.rev,
      ts: r.ts,
      authorLabel,
      confirmedBlock: r.confirmed_block ?? null,
      txSig: r.tx_sig,
      changes,
      note
    });

    prevAttrs = attrs;
    prevName = curName;
    prevLocal = curLocal;
  }

  return {
    lastFloweredTs,
    lastFruitedTs,
    entries: chronological.reverse()
  };
}
