import { useState } from 'preact/hooks';
import { fetchProfile, mintListPass, submitSignedEnvelope } from '../lib/api';
import { uuidv7 } from '../lib/canonical';
import {
  generateListKey,
  unwrapKeyringFromOwner,
  wrapKeyringForMember
} from '../lib/crypto-e2e';
import { shortKey, signCanonicalData, type LocalIdentity } from '../lib/identity';
import { getListMeta, LIST_VISIBILITY_META } from '../lib/list-meta';
import type { ListMemberEntry, TreeListInfo } from '../lib/types';
import { IconClose, IconLock, IconPlus, ListVisibilityIcon } from './Icons';

interface ListsModalProps {
  identity: LocalIdentity;
  lists: TreeListInfo[];
  activeListId: string;
  onSelectList: (listId: string) => void;
  onListsChanged: (selectListId?: string) => void;
  onClose: () => void;
}

type Tab = 'browse' | 'create' | 'manage';
type CreateVisibility = 'private_e2e' | 'curated' | 'nft_gated';

export function ListsModal({
  identity,
  lists,
  activeListId,
  onSelectList,
  onListsChanged,
  onClose
}: ListsModalProps) {
  const [tab, setTab] = useState<Tab>('browse');
  const [managingList, setManagingList] = useState<TreeListInfo | null>(null);

  // Create form
  const [visibility, setVisibility] = useState<CreateVisibility>('private_e2e');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [passSeats, setPassSeats] = useState('25');
  const [clubWriteMode, setClubWriteMode] = useState<'owner_only' | 'nft_holders'>('nft_holders');

  // Manage Private List members
  const [inviteInput, setInviteInput] = useState('');
  const [inviteRole, setInviteRole] = useState<'editor' | 'reader'>('editor');

  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleCreateList = async (e: Event) => {
    e.preventDefault();
    setError(null);
    setStatus(null);
    if (!name.trim()) {
      setError('Give your list a name.');
      return;
    }

    setBusy(true);
    try {
      const listId = uuidv7();
      const ts = Date.now();
      let accessHash: string | null = null;
      let nftGate: { type: string; creator: string; nft_id: string | null } | null = null;
      let members: ListMemberEntry[] | undefined;
      let keyEpoch: number | undefined;
      let writePolicy: { mode: string; writers: string[] } = { mode: 'owner_only', writers: [] };

      if (visibility === 'private_e2e') {
        const keyring = { 1: generateListKey() };
        const wrappedSelf = await wrapKeyringForMember(
          keyring,
          identity.privateKey,
          identity.publicKey
        );
        keyEpoch = 1;
        members = [
          {
            pubkey: identity.publicKey,
            role: 'owner',
            wrapped_key: wrappedSelf.wrapped_key,
            iv: wrappedSelf.iv
          }
        ];
      } else if (visibility === 'curated') {
        writePolicy = { mode: 'allowlist', writers: [identity.publicKey] };
      } else if (visibility === 'nft_gated') {
        const mintObj = {
          list_id: listId,
          name: name.trim(),
          owner_pubkey: identity.publicKey,
          quantity: Math.min(Math.max(Number(passSeats) || 10, 1), 10_000),
          ts
        };
        const mintSig = signCanonicalData(mintObj, identity.privateKey);
        const minted = await mintListPass(mintObj, mintSig);
        accessHash = minted.access_hash;
        nftGate = { type: 'entmoot-list', creator: minted.creator, nft_id: minted.nft_id };
        writePolicy = { mode: clubWriteMode, writers: [] };
      }

      const data: Record<string, unknown> = {
        v: 1,
        list_id: listId,
        rev: 1,
        prev_sig: null,
        owner_pubkey: identity.publicKey,
        ts,
        visibility,
        name: name.trim(),
        description: description.trim() || null,
        write_policy: writePolicy,
        nft_gate: nftGate
      };
      if (keyEpoch != null) data.key_epoch = keyEpoch;
      if (members) data.members = members;

      const envelope = {
        module: 'Entmoot',
        request: 'list_upsert',
        data,
        opt: { client: 'web-v1' },
        sig: signCanonicalData(data, identity.privateKey),
        access_hash: accessHash
      };

      await submitSignedEnvelope(envelope);
      onListsChanged(listId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create list');
    } finally {
      setBusy(false);
    }
  };

  const resolveRecipientPubkey = async (raw: string): Promise<string> => {
    const trimmed = raw.trim();
    if (/^[1-9A-HJ-NP-Za-km-z]{44}$/.test(trimmed)) return trimmed;
    const prof = await fetchProfile(trimmed);
    if (!prof) throw new Error(`Could not find user "${trimmed}". Use their @handle or 44-char key.`);
    return prof.owner_pubkey;
  };

  const handleInviteMember = async (e: Event) => {
    e.preventDefault();
    if (!managingList || managingList.visibility !== 'private_e2e') return;
    setError(null);
    setStatus(null);
    setBusy(true);
    try {
      const targetPubkey = await resolveRecipientPubkey(inviteInput);
      const existingMembers = managingList.members || [];
      if (existingMembers.some((m) => m.pubkey === targetPubkey)) {
        throw new Error('This person is already a member of this list.');
      }
      const myWrapped = managingList.my_wrapped_key;
      if (!myWrapped) throw new Error('Could not unlock list key on this device.');

      const keyring = await unwrapKeyringFromOwner(
        myWrapped.wrapped_key,
        myWrapped.iv,
        identity.privateKey,
        managingList.owner_pubkey
      );
      const wrappedForPeer = await wrapKeyringForMember(keyring, identity.privateKey, targetPubkey);

      const nextMembers: ListMemberEntry[] = [
        ...existingMembers,
        {
          pubkey: targetPubkey,
          role: inviteRole,
          wrapped_key: wrappedForPeer.wrapped_key,
          iv: wrappedForPeer.iv
        }
      ];

      const data = {
        v: 1,
        list_id: managingList.list_id,
        rev: (managingList.rev || 1) + 1,
        prev_sig: managingList.tip_sig || null,
        owner_pubkey: identity.publicKey,
        ts: Date.now(),
        visibility: 'private_e2e',
        name: managingList.name,
        description: managingList.description || null,
        write_policy: managingList.write_policy || { mode: 'owner_only', writers: [] },
        nft_gate: null,
        key_epoch: managingList.key_epoch || 1,
        members: nextMembers
      };
      const sig = signCanonicalData(data, identity.privateKey);
      await submitSignedEnvelope({
        module: 'Entmoot',
        request: 'list_upsert',
        data,
        opt: { client: 'web-v1' },
        sig,
        access_hash: null
      });
      setInviteInput('');
      setStatus(`Invited ${shortKey(targetPubkey)} as ${inviteRole}.`);
      onListsChanged();
      setManagingList({
        ...managingList,
        rev: data.rev,
        tip_sig: sig,
        members: nextMembers
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invite failed');
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeMember = async (pubkeyToRemove: string) => {
    if (!managingList || managingList.visibility !== 'private_e2e') return;
    if (
      !confirm(
        "Remove this member? A fresh encryption key will be generated so they can't read any new trees added from now on."
      )
    ) {
      return;
    }
    setError(null);
    setStatus(null);
    setBusy(true);
    try {
      const remaining = (managingList.members || []).filter((m) => m.pubkey !== pubkeyToRemove);
      const existingKeyring = managingList.my_wrapped_key
        ? await unwrapKeyringFromOwner(
            managingList.my_wrapped_key.wrapped_key,
            managingList.my_wrapped_key.iv,
            identity.privateKey,
            managingList.owner_pubkey
          )
        : {};
      const nextEpoch = (managingList.key_epoch || 1) + 1;
      const updatedKeyring = { ...existingKeyring, [nextEpoch]: generateListKey() };
      const rewrapped: ListMemberEntry[] = [];
      for (const m of remaining) {
        const w = await wrapKeyringForMember(updatedKeyring, identity.privateKey, m.pubkey);
        rewrapped.push({ pubkey: m.pubkey, role: m.role, wrapped_key: w.wrapped_key, iv: w.iv });
      }
      const data = {
        v: 1,
        list_id: managingList.list_id,
        rev: (managingList.rev || 1) + 1,
        prev_sig: managingList.tip_sig || null,
        owner_pubkey: identity.publicKey,
        ts: Date.now(),
        visibility: 'private_e2e',
        name: managingList.name,
        description: managingList.description || null,
        write_policy: managingList.write_policy || { mode: 'owner_only', writers: [] },
        nft_gate: null,
        key_epoch: nextEpoch,
        members: rewrapped
      };
      const sig = signCanonicalData(data, identity.privateKey);
      await submitSignedEnvelope({
        module: 'Entmoot',
        request: 'list_upsert',
        data,
        opt: { client: 'web-v1' },
        sig,
        access_hash: null
      });
      const myNewWrapped = rewrapped.find((m) => m.pubkey === identity.publicKey);
      setStatus(`Member removed and list rotated to key epoch v${nextEpoch}.`);
      onListsChanged();
      setManagingList({
        ...managingList,
        rev: data.rev,
        tip_sig: sig,
        key_epoch: nextEpoch,
        members: rewrapped,
        my_wrapped_key: myNewWrapped
          ? { wrapped_key: myNewWrapped.wrapped_key, iv: myNewWrapped.iv }
          : managingList.my_wrapped_key
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove member');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class="modal-card" style="max-width:500px" role="dialog" aria-label="Tree lists">
        <div style="display:flex; justify-content:space-between; align-items:center">
          <div>
            <h2 class="sheet-title">Tree Lists</h2>
            <div class="sheet-subtitle">Switch map layers or create a private list</div>
          </div>
          <button class="icon-btn" type="button" aria-label="Close" onClick={onClose}>
            <IconClose size={16} />
          </button>
        </div>

        <div style="display:flex; gap:6px">
          <button
            type="button"
            class={`chip-btn${tab === 'browse' ? ' active' : ''}`}
            onClick={() => setTab('browse')}
          >
            All Lists ({lists.length})
          </button>
          <button
            type="button"
            class={`chip-btn${tab === 'create' ? ' active' : ''}`}
            onClick={() => setTab('create')}
          >
            <IconPlus size={14} />
            <span>New List</span>
          </button>
          {managingList && (
            <button
              type="button"
              class={`chip-btn${tab === 'manage' ? ' active' : ''}`}
              onClick={() => setTab('manage')}
            >
              Members
            </button>
          )}
        </div>

        {error && <div class="error-banner">{error}</div>}
        {status && <div class="status-banner">{status}</div>}

        {tab === 'browse' && (
          <div style="display:flex; flex-direction:column; gap:8px">
            {lists.map((l) => {
              const meta = getListMeta(l.visibility);
              const isSelected = l.list_id === activeListId;
              const isMine = l.owner_pubkey === identity.publicKey;
              return (
                <div
                  key={l.list_id}
                  class="tree-card"
                  style={`flex-direction:column; gap:6px; border-color:${isSelected ? meta.pinColor : 'var(--hairline)'}; background:${isSelected ? meta.badgeBg : '#fff'}`}
                >
                  <div style="display:flex; justify-content:space-between; align-items:center; gap:8px">
                    <button
                      type="button"
                      style="text-align:left; flex:1; min-width:0"
                      onClick={() => {
                        onSelectList(l.list_id);
                        onClose();
                      }}
                    >
                      <div style="display:flex; align-items:center; gap:7px; font-weight:600; font-size:15px">
                        <span style={`display:inline-flex; color:${meta.pinColor}`}>
                          <ListVisibilityIcon visibility={l.visibility} size={15} />
                        </span>
                        <span>{l.name}</span>
                        <span style="font-weight:400; color:var(--ink-400)">({l.tree_count})</span>
                      </div>
                      <div style="font-size:12px; color:var(--ink-600); margin-top:3px">
                        {l.description || meta.summary}
                      </div>
                    </button>
                    <span
                      class="tag-pill"
                      style={`background:${meta.badgeBg}; color:${meta.badgeColor}; flex-shrink:0`}
                    >
                      {meta.shortBadge}
                    </span>
                  </div>

                  {l.visibility === 'private_e2e' && isMine && (
                    <div style="display:flex; justify-content:space-between; align-items:center; font-size:12px; color:var(--ink-600)">
                      <span>
                        {(l.members || []).length} member{(l.members || []).length === 1 ? '' : 's'} ·
                        Encrypted on device
                      </span>
                      <button
                        type="button"
                        class="chip-btn"
                        style="min-height:30px; font-size:12px"
                        onClick={() => {
                          setManagingList(l);
                          setTab('manage');
                        }}
                      >
                        Manage Access
                      </button>
                    </div>
                  )}

                  {l.visibility === 'nft_gated' && l.has_access === false && (
                    <div style="display:flex; align-items:center; gap:6px; font-size:12px; color:#6b3c0f">
                      <IconLock size={13} />
                      <span>Pass required — hold a Club pass NFT to unlock.</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {tab === 'create' && (
          <form style="display:flex; flex-direction:column; gap:12px" onSubmit={handleCreateList}>
            <div class="field">
              <label>Who can see and edit this list?</label>
              <div style="display:flex; flex-direction:column; gap:6px">
                {(['private_e2e', 'curated', 'nft_gated'] as CreateVisibility[]).map((v) => {
                  const m = LIST_VISIBILITY_META[v];
                  const active = visibility === v;
                  return (
                    <button
                      key={v}
                      type="button"
                      class="tree-card"
                      style={`flex-direction:column; gap:4px; padding:11px 13px; border-color:${active ? m.pinColor : 'var(--hairline)'}; background:${active ? m.badgeBg : '#fff'}`}
                      onClick={() => setVisibility(v)}
                    >
                      <div style="display:flex; align-items:center; gap:7px; font-weight:600; font-size:14px">
                        <span style={`display:inline-flex; color:${m.pinColor}`}>
                          <ListVisibilityIcon visibility={v} size={15} />
                        </span>
                        <span>{m.label}</span>
                      </div>
                      <div style="font-size:12px; color:var(--ink-600); line-height:1.4">
                        {m.summary}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div class="field">
              <label for="list-name">List Name</label>
              <input
                id="list-name"
                class="text-input"
                placeholder={
                  visibility === 'private_e2e'
                    ? 'e.g. Secret Fig & Persimmon Groves'
                    : visibility === 'nft_gated'
                      ? 'e.g. Bay Area Arborists Club'
                      : 'e.g. Neighborhood Heritage Oaks'
                }
                maxLength={120}
                value={name}
                onInput={(e) => setName((e.target as HTMLInputElement).value)}
              />
            </div>

            <div class="field">
              <label for="list-desc">Description (optional)</label>
              <input
                id="list-desc"
                class="text-input"
                placeholder="What belongs in this list?"
                maxLength={240}
                value={description}
                onInput={(e) => setDescription((e.target as HTMLInputElement).value)}
              />
            </div>

            {visibility === 'nft_gated' && (
              <div class="field-row">
                <div class="field">
                  <label for="pass-seats">Transferable Pass Seats</label>
                  <input
                    id="pass-seats"
                    class="text-input"
                    type="number"
                    min="1"
                    max="10000"
                    value={passSeats}
                    onInput={(e) => setPassSeats((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="field">
                  <label for="club-write">Who Can Add Trees?</label>
                  <select
                    id="club-write"
                    class="select-input"
                    value={clubWriteMode}
                    onChange={(e) =>
                      setClubWriteMode((e.target as HTMLSelectElement).value as 'owner_only' | 'nft_holders')
                    }
                  >
                    <option value="nft_holders">Any Pass Holder</option>
                    <option value="owner_only">Only Me (Owner)</option>
                  </select>
                </div>
              </div>
            )}

            <button type="submit" class="btn-primary" disabled={busy}>
              {busy ? 'Creating & signing…' : `Create ${LIST_VISIBILITY_META[visibility].label} List`}
            </button>
          </form>
        )}

        {tab === 'manage' && managingList && (
          <div style="display:flex; flex-direction:column; gap:12px">
            <div class="info-box">
              <strong style="display:flex; align-items:center; gap:6px">
                <IconLock size={13} />
                <span>
                  {managingList.name} · Key Epoch v{managingList.key_epoch || 1}
                </span>
              </strong>
              Coordinates, notes, and photos stay encrypted on your device. Removing someone rotates
              the key so they cannot read any newly added trees.
            </div>

            <form style="display:flex; flex-direction:column; gap:8px" onSubmit={handleInviteMember}>
              <div class="field">
                <label for="invite-peer">Invite by @username or 44-char Public Key</label>
                <div style="display:flex; gap:6px">
                  <input
                    id="invite-peer"
                    class="text-input"
                    placeholder="@alice or pubkey"
                    value={inviteInput}
                    onInput={(e) => setInviteInput((e.target as HTMLInputElement).value)}
                  />
                  <select
                    class="select-input"
                    style="width:110px; flex-shrink:0"
                    value={inviteRole}
                    onChange={(e) => setInviteRole((e.target as HTMLSelectElement).value as 'editor' | 'reader')}
                  >
                    <option value="editor">Editor</option>
                    <option value="reader">Reader</option>
                  </select>
                </div>
              </div>
              <button type="submit" class="btn-primary" disabled={busy || !inviteInput.trim()}>
                {busy ? 'Wrapping key & inviting…' : 'Invite Member'}
              </button>
            </form>

            <div style="display:flex; flex-direction:column; gap:6px">
              {(managingList.members || []).map((m) => (
                <div key={m.pubkey} class="rev-item">
                  <span>
                    <strong>{m.pubkey === identity.publicKey ? 'You' : shortKey(m.pubkey)}</strong> ·{' '}
                    {m.role}
                  </span>
                  {m.pubkey !== identity.publicKey && (
                    <button
                      type="button"
                      class="chip-btn chip-clear"
                      style="min-height:28px; font-size:12px"
                      disabled={busy}
                      onClick={() => handleRevokeMember(m.pubkey)}
                    >
                      Remove
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
