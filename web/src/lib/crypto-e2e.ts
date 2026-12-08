import * as secp from '@noble/secp256k1';
import { sha256 } from '@noble/hashes/sha256';
import { hexToBytes } from '@noble/hashes/utils';
import type { TreePayload } from './types';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map<string, bigint>(
  Array.from(BASE58_ALPHABET).map((ch, idx) => [ch, BigInt(idx)])
);

export type ListKeyring = Record<number, Uint8Array>;

export function decodeBase58(str: string): Uint8Array {
  let num = 0n;
  for (const ch of str) {
    const digit = BASE58_MAP.get(ch);
    if (digit === undefined) {
      throw new Error(`Invalid Base58 character: ${ch}`);
    }
    num = num * 58n + digit;
  }
  const bytes: number[] = [];
  while (num > 0n) {
    bytes.push(Number(num & 0xffn));
    num >>= 8n;
  }
  bytes.reverse();
  let leadingZeros = 0;
  for (const ch of str) {
    if (ch === '1') leadingZeros++;
    else break;
  }
  const out = new Uint8Array(leadingZeros + bytes.length);
  out.set(bytes, leadingZeros);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Derive a 256-bit AES-GCM wrapping key from secp256k1 ECDH shared X-coordinate.
 * Compatible with saito-core::crypto::generate_shared_secret.
 */
async function deriveEcdhAesKey(
  myPrivateKeyHex: string,
  peerPublicKeyBase58: string
): Promise<CryptoKey> {
  const privBytes = hexToBytes(myPrivateKeyHex);
  const peerPubBytes = decodeBase58(peerPublicKeyBase58);
  const sharedCompressed = secp.getSharedSecret(privBytes, peerPubBytes, true);
  const xCoord = sharedCompressed.subarray(1, 33);
  const keyMaterial = sha256(xCoord);
  return crypto.subtle.importKey('raw', keyMaterial as BufferSource, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt'
  ]);
}

async function importSymmetricAesKey(rawKeyBytes: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', rawKeyBytes as BufferSource, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt'
  ]);
}

export function generateListKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

export function getLatestEpochKey(keyring: ListKeyring | null): { epoch: number; key: Uint8Array } | null {
  if (!keyring) return null;
  const epochs = Object.keys(keyring)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 1)
    .sort((a, b) => b - a);
  if (epochs.length === 0) return null;
  return { epoch: epochs[0], key: keyring[epochs[0]] };
}

/**
 * Wrap a multi-epoch Private list keyring (`{ 1: K_v1, 2: K_v2 }`) for a member via ECDH + AES-GCM.
 * Keeping prior epoch keys in the wrapped keyring lets remaining members read both
 * older and newer trees seamlessly after revoking someone.
 */
export async function wrapKeyringForMember(
  keyring: ListKeyring,
  ownerPrivateKeyHex: string,
  memberPublicKeyBase58: string
): Promise<{ wrapped_key: string; iv: string }> {
  const serialized: Record<string, string> = {};
  for (const [ep, keyBytes] of Object.entries(keyring)) {
    serialized[ep] = bytesToBase64(keyBytes);
  }
  const plain = new TextEncoder().encode(JSON.stringify(serialized));
  const wrapKey = await deriveEcdhAesKey(ownerPrivateKeyHex, memberPublicKeyBase58);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrapKey, plain));
  return {
    wrapped_key: bytesToBase64(ct),
    iv: bytesToBase64(iv)
  };
}

export async function unwrapKeyringFromOwner(
  wrappedKeyB64: string,
  ivB64: string,
  myPrivateKeyHex: string,
  ownerPublicKeyBase58: string
): Promise<ListKeyring> {
  const wrapKey = await deriveEcdhAesKey(myPrivateKeyHex, ownerPublicKeyBase58);
  const iv = base64ToBytes(ivB64);
  const ct = base64ToBytes(wrappedKeyB64);
  const plain = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource }, wrapKey, ct as BufferSource)
  );

  // Backwards-compatible: handle raw 32-byte single-epoch keys as epoch 1
  if (plain.length === 32) {
    return { 1: plain };
  }

  const parsed = JSON.parse(new TextDecoder().decode(plain)) as Record<string, string>;
  const keyring: ListKeyring = {};
  for (const [ep, b64] of Object.entries(parsed)) {
    keyring[Number(ep)] = base64ToBytes(b64);
  }
  return keyring;
}

export interface EncryptedTreePayload {
  alg: 'AES-256-GCM';
  key_epoch: number;
  iv: string;
  ciphertext: string;
}

export async function encryptTreePayload(
  payload: TreePayload,
  keyring: ListKeyring
): Promise<EncryptedTreePayload> {
  const latest = getLatestEpochKey(keyring);
  if (!latest) throw new Error('Private list encryption key is unavailable.');
  const key = await importSymmetricAesKey(latest.key);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded));
  return {
    alg: 'AES-256-GCM',
    key_epoch: latest.epoch,
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(ct)
  };
}

export async function decryptTreePayload(
  encrypted: EncryptedTreePayload,
  keyring: ListKeyring
): Promise<TreePayload> {
  const epochKey = keyring[encrypted.key_epoch] || getLatestEpochKey(keyring)?.key;
  if (!epochKey) throw new Error(`Missing key for epoch ${encrypted.key_epoch}`);
  const key = await importSymmetricAesKey(epochKey);
  const iv = base64ToBytes(encrypted.iv);
  const ct = base64ToBytes(encrypted.ciphertext);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    ct as BufferSource
  );
  return JSON.parse(new TextDecoder().decode(plain)) as TreePayload;
}

/**
 * Encrypt compressed image bytes for Tier 2 private lists (12-byte IV prefix + AES-GCM ciphertext).
 */
export async function encryptMediaBytes(
  plainBytes: Uint8Array,
  keyring: ListKeyring
): Promise<Uint8Array> {
  const latest = getLatestEpochKey(keyring);
  if (!latest) throw new Error('Private list encryption key is unavailable.');
  const key = await importSymmetricAesKey(latest.key);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plainBytes as BufferSource)
  );
  const packed = new Uint8Array(12 + ct.length);
  packed.set(iv, 0);
  packed.set(ct, 12);
  return packed;
}

export async function decryptMediaBytes(
  packedBytes: Uint8Array,
  keyring: ListKeyring,
  preferredEpoch?: number
): Promise<Uint8Array> {
  const iv = packedBytes.subarray(0, 12);
  const ct = packedBytes.subarray(12);
  const candidates: Uint8Array[] = [];
  if (preferredEpoch && keyring[preferredEpoch]) candidates.push(keyring[preferredEpoch]);
  for (const ep of Object.keys(keyring)
    .map(Number)
    .sort((a, b) => b - a)) {
    if (ep !== preferredEpoch) candidates.push(keyring[ep]);
  }
  for (const rawKey of candidates) {
    try {
      const key = await importSymmetricAesKey(rawKey);
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: iv as BufferSource },
        key,
        ct as BufferSource
      );
      return new Uint8Array(plain);
    } catch {
      // try previous epoch key
    }
  }
  throw new Error('Could not decrypt private photo with available list keys');
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
