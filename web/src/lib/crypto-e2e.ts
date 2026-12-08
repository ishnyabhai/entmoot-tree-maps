import * as secp from '@noble/secp256k1';
import { sha256 } from '@noble/hashes/sha256';
import { hexToBytes } from '@noble/hashes/utils';
import type { TreePayload } from './types';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map<string, bigint>(
  Array.from(BASE58_ALPHABET).map((ch, idx) => [ch, BigInt(idx)])
);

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
async function deriveEcdhAesKey(myPrivateKeyHex: string, peerPublicKeyBase58: string): Promise<CryptoKey> {
  const privBytes = hexToBytes(myPrivateKeyHex);
  const peerPubBytes = decodeBase58(peerPublicKeyBase58);
  const sharedCompressed = secp.getSharedSecret(privBytes, peerPubBytes, true);
  // Strip 0x02/0x03 prefix -> 32-byte X coordinate, then SHA-256 domain-separate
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

export async function wrapListKeyForMember(
  listKeyBytes: Uint8Array,
  ownerPrivateKeyHex: string,
  memberPublicKeyBase58: string
): Promise<{ wrapped_key: string; iv: string }> {
  const wrapKey = await deriveEcdhAesKey(ownerPrivateKeyHex, memberPublicKeyBase58);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrapKey, listKeyBytes as BufferSource)
  );
  return {
    wrapped_key: bytesToBase64(ct),
    iv: bytesToBase64(iv)
  };
}

export async function unwrapListKeyFromOwner(
  wrappedKeyB64: string,
  ivB64: string,
  myPrivateKeyHex: string,
  ownerPublicKeyBase58: string
): Promise<Uint8Array> {
  const wrapKey = await deriveEcdhAesKey(myPrivateKeyHex, ownerPublicKeyBase58);
  const iv = base64ToBytes(ivB64);
  const ct = base64ToBytes(wrappedKeyB64);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    wrapKey,
    ct as BufferSource
  );
  return new Uint8Array(plain);
}

export interface EncryptedTreePayload {
  alg: 'AES-256-GCM';
  key_epoch: number;
  iv: string;
  ciphertext: string;
}

export async function encryptTreePayload(
  payload: TreePayload,
  listKeyBytes: Uint8Array,
  keyEpoch = 1
): Promise<EncryptedTreePayload> {
  const key = await importSymmetricAesKey(listKeyBytes);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded));
  return {
    alg: 'AES-256-GCM',
    key_epoch: keyEpoch,
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(ct)
  };
}

export async function decryptTreePayload(
  encrypted: EncryptedTreePayload,
  listKeyBytes: Uint8Array
): Promise<TreePayload> {
  const key = await importSymmetricAesKey(listKeyBytes);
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
  listKeyBytes: Uint8Array
): Promise<Uint8Array> {
  const key = await importSymmetricAesKey(listKeyBytes);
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
  listKeyBytes: Uint8Array
): Promise<Uint8Array> {
  const key = await importSymmetricAesKey(listKeyBytes);
  const iv = packedBytes.subarray(0, 12);
  const ct = packedBytes.subarray(12);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    ct as BufferSource
  );
  return new Uint8Array(plain);
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
