import { useState } from 'preact/hooks';
import {
  checkUsernameAvailability,
  claimUsernameNft,
  fetchProfile,
  submitSignedEnvelope
} from '../lib/api';
import {
  exportEncryptedKeyfile,
  importEncryptedKeyfile,
  saveIdentity,
  shortKey,
  signCanonicalData,
  type EncryptedKeyfile,
  type LocalIdentity
} from '../lib/identity';
import {
  createPasskeyBackup,
  isWebAuthnAvailable,
  loadStoredPasskeyBackup,
  restoreFromPasskeyBackup
} from '../lib/passkey';
import type { UserProfile } from '../lib/types';
import { IconChevron, IconClose, IconLock, IconShield } from './Icons';

interface IdentityModalProps {
  identity: LocalIdentity;
  profile: UserProfile | null;
  isAdmin: boolean;
  onProfileUpdated: (next: UserProfile | null) => void;
  onIdentityRestored: (next: LocalIdentity) => void;
  onFilterMine: () => void;
  onOpenAdmin: () => void;
  onClose: () => void;
}

export function IdentityModal({
  identity,
  profile,
  isAdmin,
  onProfileUpdated,
  onIdentityRestored,
  onFilterMine,
  onOpenAdmin,
  onClose
}: IdentityModalProps) {
  const [handleInput, setHandleInput] = useState(profile?.handle || '');
  const [displayName, setDisplayName] = useState(profile?.display_name || '');
  const [handleCheckMsg, setHandleCheckMsg] = useState<string | null>(null);
  const [claiming, setClaiming] = useState(false);

  const [passphrase, setPassphrase] = useState('');
  const [showBackup, setShowBackup] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const hasPasskeyBackup = Boolean(loadStoredPasskeyBackup());
  const webAuthnSupported = isWebAuthnAvailable();

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(identity.publicKey);
      setStatus('Public ID copied to clipboard.');
    } catch {
      setError('Clipboard unavailable.');
    }
  };

  const handleCheckAvailability = async (raw: string) => {
    setHandleInput(raw);
    const cleaned = raw.trim().toLowerCase();
    if (cleaned.length < 3) {
      setHandleCheckMsg(null);
      return;
    }
    try {
      const res = await checkUsernameAvailability(cleaned, profile?.nft_id);
      if (!res.valid) setHandleCheckMsg(res.reason || 'Invalid handle');
      else if (res.available) setHandleCheckMsg(`@${res.handle} is available`);
      else setHandleCheckMsg(`@${res.handle} is already taken`);
    } catch {
      setHandleCheckMsg(null);
    }
  };

  const handleSaveUsername = async (e: Event) => {
    e.preventDefault();
    setError(null);
    setStatus(null);
    const handle = handleInput.trim().toLowerCase();
    if (!handle) {
      setError('Enter a username handle (3–30 chars).');
      return;
    }
    setClaiming(true);
    try {
      let nftId = profile?.nft_id;
      let nextRev = profile ? profile.rev + 1 : 1;
      let prevSig = profile ? profile.tip_sig : null;

      if (!nftId) {
        const claim = {
          v: 1 as const,
          author_pubkey: identity.publicKey,
          handle,
          ts: Date.now()
        };
        const sig = signCanonicalData(claim, identity.privateKey);
        const minted = await claimUsernameNft(claim, sig);
        nftId = minted.nft_id;
        nextRev = 1;
        prevSig = null;
      }

      const data = {
        v: 1,
        nft_id: nftId,
        rev: nextRev,
        prev_sig: prevSig,
        author_pubkey: identity.publicKey,
        ts: Date.now(),
        handle,
        display_name: displayName.trim() || null,
        bio: profile?.bio || null,
        avatar_sha256: profile?.avatar_sha256 || null
      };

      const envelope = {
        module: 'Entmoot',
        request: 'profile_update',
        data,
        opt: { client: 'web-v1' },
        sig: signCanonicalData(data, identity.privateKey),
        access_hash: null
      };

      await submitSignedEnvelope(envelope);
      const updated = await fetchProfile(identity.publicKey);
      onProfileUpdated(updated);
      setStatus(profile ? `Username updated to @${handle}!` : `Claimed @${handle} Username NFT!`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save username');
    } finally {
      setClaiming(false);
    }
  };

  const handlePasskeySave = async () => {
    setError(null);
    setStatus(null);
    try {
      await createPasskeyBackup(identity);
      setStatus('Device key backed up with Passkey!');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Passkey backup failed');
    }
  };

  const handlePasskeyRestore = async () => {
    const stored = loadStoredPasskeyBackup();
    if (!stored) return;
    setError(null);
    setStatus(null);
    try {
      const restored = await restoreFromPasskeyBackup(stored);
      await saveIdentity(restored);
      onIdentityRestored(restored);
      setStatus(`Restored ${shortKey(restored.publicKey)} via Passkey.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Passkey restore failed');
    }
  };

  const handleExport = async () => {
    setError(null);
    setStatus(null);
    if (passphrase.length < 6) {
      setError('Enter a backup passphrase (at least 6 characters).');
      return;
    }
    try {
      const keyfile = await exportEncryptedKeyfile(identity, passphrase);
      const blob = new Blob([JSON.stringify(keyfile, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `entmoot-backup-${identity.publicKey.slice(0, 8)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setStatus('Encrypted keyfile downloaded safely.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backup export failed');
    }
  };

  const handleImport = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    setError(null);
    setStatus(null);
    if (passphrase.length < 1) {
      setError('Enter the passphrase for this backup file first.');
      return;
    }
    try {
      const parsed = JSON.parse(await file.text()) as EncryptedKeyfile;
      const restored = await importEncryptedKeyfile(parsed, passphrase);
      onIdentityRestored(restored);
      setStatus(`Restored identity ${shortKey(restored.publicKey)}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Wrong passphrase or invalid backup file');
    }
  };

  return (
    <div class="modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class="modal-card" role="dialog" aria-label="Device identity and username">
        <div style="display:flex; justify-content:space-between; align-items:center">
          <div>
            <h2 class="sheet-title">{profile ? `@${profile.handle}` : 'Your Device Key'}</h2>
            <div class="sheet-subtitle">
              {profile
                ? `Editable Username NFT · v${profile.rev}${profile.utxo_backed ? ' · On-Chain UTXO' : ''}`
                : 'Zero account needed — stored locally'}
            </div>
          </div>
          <button class="icon-btn" type="button" aria-label="Close" onClick={onClose}>
            <IconClose size={16} />
          </button>
        </div>

        {status && <div class="status-banner">{status}</div>}
        {error && <div class="error-banner">{error}</div>}

        <form class="info-box" style="display:flex; flex-direction:column; gap:8px" onSubmit={handleSaveUsername}>
          <strong>{profile ? 'Edit Your Username' : 'Claim an Editable Username'}</strong>
          <div class="field-row">
            <input
              class="text-input"
              placeholder="treebeard"
              value={handleInput}
              onInput={(e) => handleCheckAvailability((e.target as HTMLInputElement).value)}
            />
            <input
              class="text-input"
              placeholder="Display name"
              value={displayName}
              onInput={(e) => setDisplayName((e.target as HTMLInputElement).value)}
            />
          </div>
          {handleCheckMsg && (
            <div style="font-size:12px; color:var(--forest-700)">{handleCheckMsg}</div>
          )}
          <button type="submit" class="btn-primary" disabled={claiming}>
            {claiming
              ? 'Signing & publishing…'
              : profile
                ? 'Update @handle (Free)'
                : 'Claim Username NFT'}
          </button>
        </form>

        <div class="info-box">
          <strong>Your Public Author ID</strong>
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-top:4px">
            <code style="font-size:11px; word-break:break-all">{identity.publicKey}</code>
            <button type="button" class="chip-btn" onClick={handleCopy}>
              Copy
            </button>
          </div>
        </div>

        <div style="display:flex; gap:8px">
          <button
            type="button"
            class="btn-secondary btn-grow"
            onClick={() => {
              onFilterMine();
              onClose();
            }}
          >
            Show My Trees
          </button>
          {isAdmin && (
            <button
              type="button"
              class="btn-secondary"
              onClick={() => {
                onClose();
                onOpenAdmin();
              }}
            >
              <IconShield size={15} />
              <span>Admin</span>
            </button>
          )}
        </div>

        <div>
          <button
            type="button"
            class="disclosure-btn"
            aria-expanded={showBackup}
            onClick={() => setShowBackup((v) => !v)}
          >
            <span>Backup &amp; key recovery</span>
            <span
              style={`display:inline-flex; transition:transform 0.15s ease; transform:rotate(${showBackup ? '180deg' : '0deg'})`}
            >
              <IconChevron size={15} />
            </span>
          </button>

          {showBackup && (
            <div style="display:flex; flex-direction:column; gap:10px; padding-top:8px">
              {webAuthnSupported && (
                <div style="display:flex; gap:8px">
                  <button type="button" class="btn-secondary btn-grow" onClick={handlePasskeySave}>
                    <IconLock size={15} />
                    <span>Back Up With Passkey</span>
                  </button>
                  {hasPasskeyBackup && (
                    <button type="button" class="btn-secondary" onClick={handlePasskeyRestore}>
                      Unlock
                    </button>
                  )}
                </div>
              )}

              <div class="field">
                <label for="backup-pass">Encrypted Keyfile (Fallback)</label>
                <input
                  id="backup-pass"
                  class="text-input"
                  type="password"
                  placeholder="Passphrase to lock/unlock keyfile"
                  value={passphrase}
                  onInput={(e) => setPassphrase((e.target as HTMLInputElement).value)}
                />
              </div>

              <div style="display:flex; gap:8px">
                <button type="button" class="btn-secondary btn-grow" onClick={handleExport}>
                  Download Keyfile
                </button>
                <label class="btn-secondary" style="cursor:pointer">
                  Restore
                  <input
                    type="file"
                    accept="application/json,.json"
                    style="display:none"
                    onChange={handleImport}
                  />
                </label>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
