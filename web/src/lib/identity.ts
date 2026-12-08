import * as secp from '@noble/secp256k1';
import { blake3 } from '@noble/hashes/blake3';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { canonicalJson } from './canonical';

secp.etc.hmacSha256Sync = (k, ...m) => hmac(sha256, k, secp.etc.concatBytes(...m));

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const IDB_NAME = 'entmoot-identity-v1';
const IDB_STORE = 'keys';
const IDB_KEY = 'primary';
const LS_FALLBACK_KEY = 'entmoot_identity_v1';

export interface LocalIdentity {
  publicKey: string; // 44-char Base58 Saito compressed secp256k1 pubkey
  privateKey: string; // 64-char hex 32-byte secret key
  createdAt: number;
}

export function encodeBase58(bytes: Uint8Array): string {
  let num = 0n;
  for (const b of bytes) {
    num = (num << 8n) + BigInt(b);
  }
  let encoded = '';
  while (num > 0n) {
    const rem = Number(num % 58n);
    encoded = BASE58_ALPHABET[rem] + encoded;
    num /= 58n;
  }
  for (const b of bytes) {
    if (b === 0) encoded = '1' + encoded;
    else break;
  }
  return encoded;
}

/**
 * Generates a Saito-compatible secp256k1 keypair.
 * Rejection-samples until base58(compressedPubkey).length === 44,
 * matching saito-core/src/core/util/crypto.rs::generate_keys.
 */
export function generateSaitoIdentity(): LocalIdentity {
  for (;;) {
    const privBytes = secp.utils.randomPrivateKey();
    const pubBytes = secp.getPublicKey(privBytes, true);
    const publicKey = encodeBase58(pubBytes);
    if (publicKey.length === 44) {
      return {
        publicKey,
        privateKey: bytesToHex(privBytes),
        createdAt: Date.now()
      };
    }
  }
}

/**
 * Signs an arbitrary UTF-8 message string using Blake3 + compact 64-byte secp256k1 ECDSA.
 * Byte-for-byte compatible with mod/entmoot/lib/crypto.js::signMessage and saito-core.
 */
export function signRawMessage(message: string, privateKeyHex: string): string {
  const digest = blake3(new TextEncoder().encode(message));
  const sig = secp.sign(digest, hexToBytes(privateKeyHex), { lowS: true });
  return sig.toCompactHex();
}

/**
 * Signs canonical JSON data using Blake3 + compact 64-byte secp256k1 ECDSA.
 * Byte-for-byte compatible with mod/entmoot/lib/crypto.js and saito-core.
 */
export function signCanonicalData(data: unknown, privateKeyHex: string): string {
  return signRawMessage(canonicalJson(data), privateKeyHex);
}

export function shortKey(pubkey: string): string {
  if (!pubkey || pubkey.length < 12) return pubkey;
  return `${pubkey.slice(0, 6)}…${pubkey.slice(-4)}`;
}

function openIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function readIdb(): Promise<LocalIdentity | null> {
  try {
    const db = await openIdb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
      req.onsuccess = () => resolve((req.result as LocalIdentity) || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    try {
      const raw = localStorage.getItem(LS_FALLBACK_KEY);
      return raw ? (JSON.parse(raw) as LocalIdentity) : null;
    } catch {
      return null;
    }
  }
}

export async function saveIdentity(id: LocalIdentity): Promise<void> {
  try {
    const db = await openIdb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(id, IDB_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    localStorage.setItem(LS_FALLBACK_KEY, JSON.stringify(id));
  }
}

export async function loadOrCreateIdentity(): Promise<LocalIdentity> {
  const existing = await readIdb();
  if (existing && existing.publicKey?.length === 44 && existing.privateKey?.length === 64) {
    return existing;
  }
  const fresh = generateSaitoIdentity();
  await saveIdentity(fresh);
  return fresh;
}

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function derivePassphraseKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations: 210_000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export interface EncryptedKeyfile {
  format: 'entmoot-keyfile-v1';
  publicKey: string;
  kdf: 'PBKDF2-SHA256-210000';
  salt: string;
  iv: string;
  ciphertext: string;
  exportedAt: number;
}

export async function exportEncryptedKeyfile(
  identity: LocalIdentity,
  passphrase: string
): Promise<EncryptedKeyfile> {
  if (!crypto.subtle) {
    throw new Error('Encrypted keyfile export requires HTTPS (secure context)');
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await derivePassphraseKey(passphrase, salt);
  const plaintext = new TextEncoder().encode(JSON.stringify(identity));
  const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, plaintext);

  return {
    format: 'entmoot-keyfile-v1',
    publicKey: identity.publicKey,
    kdf: 'PBKDF2-SHA256-210000',
    salt: toBase64(salt),
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(cipherBuf)),
    exportedAt: Date.now()
  };
}

export async function importEncryptedKeyfile(
  keyfile: EncryptedKeyfile,
  passphrase: string
): Promise<LocalIdentity> {
  if (!crypto.subtle) {
    throw new Error('Encrypted keyfile import requires HTTPS (secure context)');
  }
  if (keyfile?.format !== 'entmoot-keyfile-v1') {
    throw new Error('Unrecognized keyfile format');
  }
  const salt = fromBase64(keyfile.salt);
  const iv = fromBase64(keyfile.iv);
  const ciphertext = fromBase64(keyfile.ciphertext);
  const aesKey = await derivePassphraseKey(passphrase, salt);

  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    aesKey,
    ciphertext as BufferSource
  );
  const parsed = JSON.parse(new TextDecoder().decode(plainBuf)) as LocalIdentity;
  const derivedPub = encodeBase58(secp.getPublicKey(hexToBytes(parsed.privateKey), true));
  if (derivedPub !== parsed.publicKey || derivedPub.length !== 44) {
    throw new Error('Keyfile integrity check failed');
  }
  await saveIdentity(parsed);
  return parsed;
}
