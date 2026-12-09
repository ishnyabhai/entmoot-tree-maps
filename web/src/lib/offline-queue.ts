/**
 * IndexedDB offline field queue for Entmoot.
 * When a mapper records a tree in a forest with zero cell service, compressed
 * photos + tree metadata are safely persisted locally and auto-published to
 * Saito Layer-1 as soon as connectivity returns.
 */

import { submitSignedEnvelope, uploadEncryptedMediaBlob, uploadMediaBlob } from './api';
import {
  encryptMediaBytes,
  encryptTreePayload,
  sha256HexBytes,
  type ListKeyring
} from './crypto-e2e';
import { signCanonicalData, type LocalIdentity } from './identity';
import type { TreePhoto, TreeRecord } from './types';

export interface QueuedPhotoBlob {
  displayBytes: Uint8Array;
  thumbBytes: Uint8Array;
  displaySha256: string;
  thumbSha256: string;
  w: number;
  h: number;
  mime: 'image/webp' | 'image/jpeg' | 'image/png';
}

export interface PendingTreeSubmission {
  id: string;
  createdAt: number;
  treeId: string;
  rev: number;
  prevSig: string | null;
  listId: string;
  visibility: TreeRecord['visibility'];
  accessHash: string | null;
  plaintextPayload: {
    lat: number;
    lng: number;
    gps_accuracy_m: number | null;
    name: string | null;
    species_common: string | null;
    species_scientific: string | null;
    description: string | null;
    attrs: Record<string, unknown>;
    photos: TreePhoto[];
    tags: string[];
  };
  newPhotos: QueuedPhotoBlob[];
}

const DB_NAME = 'entmoot-offline-outbox-v1';
const STORE_NAME = 'pending';

function openOutboxDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE_NAME)) {
        req.result.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function enqueueOfflineTree(item: PendingTreeSubmission): Promise<void> {
  const db = await openOutboxDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(item);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export async function listOfflineTrees(): Promise<PendingTreeSubmission[]> {
  try {
    const db = await openOutboxDb();
    const items = await new Promise<PendingTreeSubmission[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve((req.result as PendingTreeSubmission[]) || []);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return items.sort((a, b) => a.createdAt - b.createdAt);
  } catch {
    return [];
  }
}

export async function removeOfflineTree(id: string): Promise<void> {
  const db = await openOutboxDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export function isLikelyNetworkError(err: unknown): boolean {
  if (!navigator.onLine) return true;
  if (err instanceof TypeError) return true;
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('load failed') ||
    msg.includes('network request failed')
  );
}

export async function flushOfflineQueue(
  identity: LocalIdentity,
  listKeys: Record<string, ListKeyring>
): Promise<{ published: number; remaining: number }> {
  if (!navigator.onLine) {
    const items = await listOfflineTrees();
    return { published: 0, remaining: items.length };
  }

  const items = await listOfflineTrees();
  let published = 0;

  for (const item of items) {
    try {
      const uploadedPhotos: TreePhoto[] = [...item.plaintextPayload.photos];
      const isPrivate = item.visibility === 'private_e2e';
      const keyring = isPrivate ? listKeys[item.listId] : null;
      if (isPrivate && !keyring) {
        continue;
      }

      for (const p of item.newPhotos) {
        if (isPrivate && keyring) {
          const encDisplay = await encryptMediaBytes(p.displayBytes, keyring);
          const encThumb = await encryptMediaBytes(p.thumbBytes, keyring);
          const encDisplaySha = await sha256HexBytes(encDisplay);
          const encThumbSha = await sha256HexBytes(encThumb);
          await uploadEncryptedMediaBlob(encDisplay, encDisplaySha);
          await uploadEncryptedMediaBlob(encThumb, encThumbSha);
          uploadedPhotos.push({
            sha256: encDisplaySha,
            thumb_sha256: encThumbSha,
            w: p.w,
            h: p.h,
            mime: p.mime
          });
        } else {
          await uploadMediaBlob(p.displayBytes, p.mime, p.displaySha256);
          await uploadMediaBlob(p.thumbBytes, p.mime, p.thumbSha256);
          uploadedPhotos.push({
            sha256: p.displaySha256,
            thumb_sha256: p.thumbSha256,
            w: p.w,
            h: p.h,
            mime: p.mime
          });
        }
      }

      const finalPlain = { ...item.plaintextPayload, photos: uploadedPhotos };
      const wirePayload =
        isPrivate && keyring ? await encryptTreePayload(finalPlain, keyring) : finalPlain;

      const data = {
        v: 1,
        tree_id: item.treeId,
        rev: item.rev,
        prev_sig: item.prevSig,
        list_id: item.listId,
        author_pubkey: identity.publicKey,
        ts: Date.now(),
        visibility: item.visibility,
        payload: wirePayload
      };

      const sig = signCanonicalData(data, identity.privateKey);
      await submitSignedEnvelope({
        module: 'Entmoot',
        request: 'tree_upsert',
        data,
        opt: { client: 'web-v1-offline' },
        sig,
        access_hash: item.accessHash
      });

      await removeOfflineTree(item.id);
      published += 1;
    } catch (err) {
      if (isLikelyNetworkError(err)) {
        break;
      }
      // Leave item in queue if transiently rejected (e.g. server restarting)
    }
  }

  const remaining = (await listOfflineTrees()).length;
  return { published, remaining };
}
