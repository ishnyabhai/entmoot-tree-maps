import { useState } from 'preact/hooks';
import {
  exportEncryptedKeyfile,
  importEncryptedKeyfile,
  shortKey,
  type EncryptedKeyfile,
  type LocalIdentity
} from '../lib/identity';

interface IdentityModalProps {
  identity: LocalIdentity;
  onIdentityRestored: (next: LocalIdentity) => void;
  onFilterMine: () => void;
  onClose: () => void;
}

export function IdentityModal({
  identity,
  onIdentityRestored,
  onFilterMine,
  onClose
}: IdentityModalProps) {
  const [passphrase, setPassphrase] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(identity.publicKey);
      setStatus('Public ID copied to clipboard.');
    } catch {
      setError('Clipboard unavailable.');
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
      <div class="modal-card" role="dialog" aria-label="Device identity and backup">
        <div style="display:flex; justify-content:space-between; align-items:center">
          <h2 class="sheet-title">Your Device Key</h2>
          <button class="icon-btn" type="button" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>

        <p style="margin:0; font-size:14px; color:var(--ink-600); line-height:1.45">
          Entmoot automatically created a private signing key on this device so you can map and
          edit trees without creating an account or touching a crypto wallet.
        </p>

        <div class="info-box">
          <strong>Your Public Author ID</strong>
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-top:4px">
            <code style="font-size:11px; word-break:break-all">{identity.publicKey}</code>
            <button type="button" class="chip-btn" onClick={handleCopy}>
              Copy
            </button>
          </div>
        </div>

        <button
          type="button"
          class="btn-secondary"
          onClick={() => {
            onFilterMine();
            onClose();
          }}
        >
          Show Only My Mapped Trees
        </button>

        {status && <div class="status-banner">{status}</div>}
        {error && <div class="error-banner">{error}</div>}

        <div class="field">
          <label for="backup-pass">Backup Passphrase</label>
          <input
            id="backup-pass"
            class="text-input"
            type="password"
            placeholder="Used to lock/unlock your keyfile"
            value={passphrase}
            onInput={(e) => setPassphrase((e.target as HTMLInputElement).value)}
          />
        </div>

        <div style="display:flex; gap:8px">
          <button type="button" class="btn-primary btn-grow" onClick={handleExport}>
            Download Backup
          </button>
          <label class="btn-secondary" style="cursor:pointer">
            Restore
            <input type="file" accept="application/json,.json" style="display:none" onChange={handleImport} />
          </label>
        </div>
      </div>
    </div>
  );
}
