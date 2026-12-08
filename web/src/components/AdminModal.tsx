import { useEffect, useState } from 'preact/hooks';
import {
  fetchAdminConfig,
  fetchAdminOverview,
  fetchAdminTrees,
  loginAdminSession,
  moderateTarget,
  updateAdminConfig
} from '../lib/api';
import { shortKey, signRawMessage, type LocalIdentity } from '../lib/identity';
import type { AdminOverview, ModerationQueueItem } from '../lib/types';
import { IconClose, IconLock } from './Icons';

interface AdminModalProps {
  identity: LocalIdentity;
  onModerationChanged: () => void;
  onClose: () => void;
}

type AdminTab = 'overview' | 'moderation' | 'config';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function AdminModal({ identity, onModerationChanged, onClose }: AdminModalProps) {
  const [token, setToken] = useState<string | null>(null);
  const [tab, setTab] = useState<AdminTab>('overview');
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [queue, setQueue] = useState<ModerationQueueItem[]>([]);
  const [queueFilter, setQueueFilter] = useState<'all' | 'active' | 'hidden' | 'deleted'>('all');
  const [powDifficulty, setPowDifficulty] = useState('50000');
  const [rateLimit, setRateLimit] = useState('30');
  const [saitoOptions, setSaitoOptions] = useState<Record<string, unknown> | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadTabData = async (activeToken: string, activeTab: AdminTab, filter = queueFilter) => {
    setError(null);
    try {
      if (activeTab === 'overview') {
        const ov = await fetchAdminOverview(activeToken);
        setOverview(ov);
      } else if (activeTab === 'moderation') {
        const res = await fetchAdminTrees(activeToken, filter);
        setQueue(res.items);
      } else if (activeTab === 'config') {
        const cfg = await fetchAdminConfig(activeToken);
        setPowDifficulty(String(cfg.runtime.powDefaultMaxNumber));
        setRateLimit(String(cfg.runtime.powMaxPerPubkeyPerWindow));
        setSaitoOptions(cfg.saitoOptions);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Admin request failed');
    }
  };

  useEffect(() => {
    if (token) {
      loadTabData(token, tab, queueFilter);
    }
  }, [token, tab, queueFilter]);

  const handleUnlock = async () => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const session = await loginAdminSession(identity.publicKey, (msg) =>
        signRawMessage(msg, identity.privateKey)
      );
      setToken(session.token);
      setStatus('Admin session unlocked (expires in 15 min).');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Admin unlock failed');
    } finally {
      setBusy(false);
    }
  };

  const handleModerate = async (
    targetType: 'tree' | 'author',
    targetId: string,
    hidden: boolean
  ) => {
    if (!token) return;
    setError(null);
    setStatus(null);
    try {
      await moderateTarget(token, {
        targetType,
        targetId,
        hidden,
        reason: hidden ? 'admin_hidden' : 'admin_restored'
      });
      await loadTabData(token, 'moderation', queueFilter);
      onModerationChanged();
      setStatus(hidden ? `Hidden ${targetType}.` : `Restored ${targetType}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Moderation action failed');
    }
  };

  const handleSaveConfig = async (e: Event) => {
    e.preventDefault();
    if (!token) return;
    setError(null);
    setStatus(null);
    try {
      await updateAdminConfig(token, {
        powDefaultMaxNumber: Number(powDifficulty),
        powMaxPerPubkeyPerWindow: Number(rateLimit)
      });
      setStatus('Runtime anti-spam config updated.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save config');
    }
  };

  return (
    <div class="modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class="modal-card" style="max-width:540px" role="dialog" aria-label="VPS Admin Panel">
        <div style="display:flex; justify-content:space-between; align-items:center">
          <div>
            <h2 class="sheet-title">VPS Node Admin</h2>
            <div class="sheet-subtitle">Signed pubkey auth · zero passwords</div>
          </div>
          <button class="icon-btn" type="button" aria-label="Close" onClick={onClose}>
            <IconClose size={16} />
          </button>
        </div>

        {error && <div class="error-banner">{error}</div>}
        {status && <div class="status-banner">{status}</div>}

        {!token ? (
          <div style="display:flex; flex-direction:column; gap:10px">
            <p style="margin:0; font-size:14px; color:var(--ink-600); line-height:1.45">
              Sign a one-time challenge using your device key (<code>{shortKey(identity.publicKey)}</code>)
              to manage this headless Saito node. Your key must be listed in{' '}
              <code>ENTMOOT_ADMIN_PUBKEYS</code> on the server.
            </p>
            <button type="button" class="btn-primary" onClick={handleUnlock} disabled={busy}>
              <IconLock size={15} />
              <span>{busy ? 'Signing challenge…' : 'Unlock Admin With Device Key'}</span>
            </button>
          </div>
        ) : (
          <>
            <div style="display:flex; gap:6px">
              {(['overview', 'moderation', 'config'] as AdminTab[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  class={`chip-btn${tab === t ? ' active' : ''}`}
                  style="text-transform:capitalize"
                  onClick={() => setTab(t)}
                >
                  {t}
                </button>
              ))}
            </div>

            {tab === 'overview' && overview && (
              <div style="display:flex; flex-direction:column; gap:10px">
                <div class="info-grid">
                  <div class="info-box">
                    <strong>Memory (RSS / Heap)</strong>
                    {overview.memory.rssMb} MB / {overview.memory.heapUsedMb} MB
                  </div>
                  <div class="info-box">
                    <strong>Sponsor Wallet</strong>
                    {(Number(overview.node.balanceNolan) / 1e8).toFixed(4)} SAITO
                  </div>
                  <div class="info-box">
                    <strong>Saito Peers / Block</strong>
                    {overview.node.peerCount} peers · #{overview.node.latestBlockId}
                  </div>
                  <div class="info-box">
                    <strong>SQLite + Media Disk</strong>
                    {formatBytes(overview.storage.dbBytes)} DB · {overview.storage.mediaFiles} files (
                    {formatBytes(overview.storage.mediaBytes)})
                  </div>
                  <div class="info-box">
                    <strong>Trees (Active / Hidden)</strong>
                    {overview.stats.trees} active · {overview.stats.hiddenTrees} hidden
                  </div>
                  <div class="info-box">
                    <strong>Profiles / NFTs</strong>
                    {overview.stats.profiles} handles · {overview.stats.trackedNfts} tracked NFTs
                  </div>
                </div>
                <div class="info-box">
                  <strong>Node Public Key</strong>
                  <code style="font-size:11px; word-break:break-all">{overview.node.publicKey}</code>
                </div>
              </div>
            )}

            {tab === 'moderation' && (
              <div style="display:flex; flex-direction:column; gap:10px">
                <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center">
                  {(['all', 'active', 'hidden', 'deleted'] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      class={`chip-btn${queueFilter === f ? ' active' : ''}`}
                      style="text-transform:capitalize"
                      onClick={() => setQueueFilter(f)}
                    >
                      {f}
                    </button>
                  ))}
                  <a
                    href="/api/entmoot/moderation-list"
                    target="_blank"
                    rel="noreferrer"
                    class="chip-btn"
                    style="text-decoration:none; margin-left:auto"
                  >
                    Signed Mod List ↗
                  </a>
                </div>

                {queue.length === 0 ? (
                  <div class="info-box">No trees in this view.</div>
                ) : (
                  <div style="display:flex; flex-direction:column; gap:8px; max-height:300px; overflow-y:auto">
                    {queue.map((t) => (
                      <div key={t.tree_id} class="info-box" style="display:flex; justify-content:space-between; align-items:center; gap:8px">
                        <div style="min-width:0">
                          <div style="font-weight:700; font-size:13px">
                            {t.name || t.species_com || t.species_sci || 'Unnamed'}{' '}
                            {t.mod_hidden ? '(HIDDEN)' : ''}
                            {t.deleted ? '(DELETED)' : ''}
                          </div>
                          <div style="font-size:11px; color:var(--ink-600)">
                            {t.author_handle ? `@${t.author_handle}` : shortKey(t.original_author)} · v{t.rev}
                          </div>
                        </div>
                        <div style="display:flex; gap:6px; flex-shrink:0">
                          <button
                            type="button"
                            class="chip-btn"
                            onClick={() => handleModerate('tree', t.tree_id, !t.mod_hidden)}
                          >
                            {t.mod_hidden ? 'Restore' : 'Hide'}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {tab === 'config' && (
              <form style="display:flex; flex-direction:column; gap:10px" onSubmit={handleSaveConfig}>
                <div class="field-row">
                  <div class="field">
                    <label for="cfg-pow">ALTCHA PoW Difficulty</label>
                    <input
                      id="cfg-pow"
                      class="text-input"
                      type="number"
                      min="500"
                      max="2000000"
                      value={powDifficulty}
                      onInput={(e) => setPowDifficulty((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <div class="field">
                    <label for="cfg-rate">Max Posts / Author (10m)</label>
                    <input
                      id="cfg-rate"
                      class="text-input"
                      type="number"
                      min="1"
                      max="10000"
                      value={rateLimit}
                      onInput={(e) => setRateLimit((e.target as HTMLInputElement).value)}
                    />
                  </div>
                </div>
                <button type="submit" class="btn-primary">
                  Save Runtime Limits
                </button>
                {saitoOptions && (
                  <div class="field">
                    <label>Saito Node Options (read-only, private key redacted)</label>
                    <pre style="margin:0; padding:10px; border-radius:10px; background:var(--paper-muted); font-size:11px; overflow:auto; max-height:180px">
                      {JSON.stringify(saitoOptions, null, 2)}
                    </pre>
                  </div>
                )}
              </form>
            )}
          </>
        )}
      </div>
    </div>
  );
}
