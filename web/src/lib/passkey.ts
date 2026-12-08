import type { LocalIdentity } from './identity';

export interface PasskeyBackupBlob {
  format: 'entmoot-passkey-prf-v1';
  credentialId: string;
  publicKey: string;
  salt: string;
  iv: string;
  ciphertext: string;
}

const PASSKEY_LS_KEY = 'entmoot_passkey_backup_v1';

function toBase64Url(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function isWebAuthnAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential === 'function' &&
    Boolean(navigator.credentials?.create) &&
    Boolean(navigator.credentials?.get)
  );
}

export function loadStoredPasskeyBackup(): PasskeyBackupBlob | null {
  try {
    const raw = localStorage.getItem(PASSKEY_LS_KEY);
    return raw ? (JSON.parse(raw) as PasskeyBackupBlob) : null;
  } catch {
    return null;
  }
}

async function importPrfAesKey(prfBytes: ArrayBuffer): Promise<CryptoKey> {
  const hash = await crypto.subtle.digest('SHA-256', prfBytes);
  return crypto.subtle.importKey('raw', hash, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/**
 * Create a device Passkey (Face ID / Touch ID) using WebAuthn PRF extension to
 * deterministically derive an AES-256-GCM wrapping key for the local secp256k1 keypair.
 */
export async function createPasskeyBackup(identity: LocalIdentity): Promise<PasskeyBackupBlob> {
  if (!isWebAuthnAvailable()) {
    throw new Error('Passkeys are not supported in this browser; use the encrypted keyfile below.');
  }

  const prfSalt = crypto.getRandomValues(new Uint8Array(32));
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const userId = new TextEncoder().encode(identity.publicKey.slice(0, 32));

  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: 'Entmoot Tree Map', id: window.location.hostname },
      user: {
        id: userId,
        name: `entmoot-${identity.publicKey.slice(0, 8)}`,
        displayName: `Entmoot (${identity.publicKey.slice(0, 8)})`
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 }
      ],
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required'
      },
      extensions: {
        prf: { eval: { first: prfSalt } }
      } as AuthenticationExtensionsClientInputs
    }
  })) as PublicKeyCredential | null;

  if (!cred) {
    throw new Error('Passkey creation was cancelled.');
  }

  const extResults = cred.getClientExtensionResults() as {
    prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } };
  };
  let prfFirst = extResults?.prf?.results?.first;

  // Some browsers require a follow-up get() assertion to read the PRF output
  if (!prfFirst) {
    if (extResults?.prf?.enabled === false) {
      throw new Error('This authenticator does not support Passkey PRF encryption — use the encrypted keyfile backup below.');
    }
    const assertion = (await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials: [{ type: 'public-key', id: cred.rawId }],
        userVerification: 'required',
        extensions: {
          prf: { eval: { first: prfSalt } }
        } as AuthenticationExtensionsClientInputs
      }
    })) as PublicKeyCredential | null;
    const assertExt = assertion?.getClientExtensionResults() as {
      prf?: { results?: { first?: ArrayBuffer } };
    };
    prfFirst = assertExt?.prf?.results?.first;
  }

  if (!prfFirst) {
    throw new Error('Authenticator did not return PRF output — use the encrypted keyfile backup below.');
  }

  const aesKey = await importPrfAesKey(prfFirst);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(identity));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, plaintext)
  );

  const backup: PasskeyBackupBlob = {
    format: 'entmoot-passkey-prf-v1',
    credentialId: toBase64Url(new Uint8Array(cred.rawId)),
    publicKey: identity.publicKey,
    salt: toBase64Url(prfSalt),
    iv: toBase64Url(iv),
    ciphertext: toBase64Url(ciphertext)
  };
  localStorage.setItem(PASSKEY_LS_KEY, JSON.stringify(backup));
  return backup;
}

export async function restoreFromPasskeyBackup(backup: PasskeyBackupBlob): Promise<LocalIdentity> {
  if (!isWebAuthnAvailable()) {
    throw new Error('Passkeys are not supported in this browser.');
  }
  const prfSalt = fromBase64Url(backup.salt);
  const credId = fromBase64Url(backup.credentialId);

  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: [{ type: 'public-key', id: credId as BufferSource }],
      userVerification: 'required',
      extensions: {
        prf: { eval: { first: prfSalt as BufferSource } }
      } as AuthenticationExtensionsClientInputs
    }
  })) as PublicKeyCredential | null;

  if (!assertion) {
    throw new Error('Passkey unlock cancelled.');
  }
  const ext = assertion.getClientExtensionResults() as {
    prf?: { results?: { first?: ArrayBuffer } };
  };
  const prfFirst = ext?.prf?.results?.first;
  if (!prfFirst) {
    throw new Error('Passkey did not return PRF secret.');
  }

  const aesKey = await importPrfAesKey(prfFirst);
  const iv = fromBase64Url(backup.iv);
  const ct = fromBase64Url(backup.ciphertext);
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    aesKey,
    ct as BufferSource
  );
  return JSON.parse(new TextDecoder().decode(plainBuf)) as LocalIdentity;
}
