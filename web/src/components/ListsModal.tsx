import { useState } from 'preact/hooks';
import { fetchProfile, grantListPass, mintListPass, submitSignedEnvelope } from '../lib/api';
import { uuidv7 } from '../lib/canonical';
import {
  generateListKey,
  unwrapKeyringFromOwner,
  wrapKeyringForMember
} from '../lib/crypto-e2e';
import { shortKey, signCanonicalData, type LocalIdentity } from '../lib/identity';
import { getListMeta, getWriteAccessSummary } from '../lib/list-meta';
import type { ListMemberEntry, TreeListInfo } from '../lib/types';
import { IconClose, IconDownload, IconLock, IconPlus, IconShare, ListVisibilityIcon } from './Icons';

interface ListsModalProps {
  identity: LocalIdentity;
  lists: TreeListInfo[];
  activeListId: string;
  overlayListIds: string[];
  onSelectList: (listId: string) => void;
  onToggleOverlay: (listId: string) => void;
  onShareList: (list: TreeListInfo) => void;
  onExportListCsv: (list: TreeListInfo) => void;
  onListsChanged: (selectListId?: string) => void;
  onClose: () => void;
}

type Tab = 'browse' | 'create' | 'manage';
type ReadVisibility = 'curated' | 'nft_gated' | 'private_e2e';
type WriteOption = 'owner_only' | 'allowlist' | 'readers';

function toWritePolicyMode(
  visibility: ReadVisibility,
  option: WriteOption
): 'owner_only' | 'allowlist' | 'open' | 'nft_holders' {
  if (option === 'owner_only') return 'owner_only';
  if (option === 'allowlist') return 'allowlist';
  return visibility === 'nft_gated' ? 'nft_holders' : 'open';
}

function fromWritePolicyMode(mode?: string): WriteOption {
  if (mode === 'open' || mode === 'nft_holders') return 'readers';
  if (mode === 'allowlist') return 'allowlist';
  return 'owner_only';
}

function describePermissions(readAccess: ReadVisibility, writeOption: WriteOption): string {
  const readPart =
    readAccess === 'private_e2e'
      ? 'Encrypted on device — only invited people can view (server-blind).'
      : readAccess === 'nft_gated'
        ? 'Anyone holding a Club Pass NFT can view (host server can read).'
        : 'Everyone on the map can view.';

  const writePart =
    writeOption === 'owner_only'
      ? 'Only you can add or edit trees.'
      : writeOption === 'allowlist'
        ? readAccess === 'private_e2e'
          ? 'You choose per member who is Read-only vs. Editor.'
          : 'Only you and your approved editors can add or edit trees.'
        : readAccess === 'private_e2e'
          ? 'Every invited member can add trees.'
          : readAccess === 'nft_gated'
            ? 'Any Club Pass holder can add trees.'
            : 'Anyone visiting can add trees.';

  return `${readPart} ${writePart}`;
}

export function ListsModal({
  identity,
  lists,
  activeListId,
  overlayListIds,
  onSelectList,
  onToggleOverlay,
  onShareList,
  onExportListCsv,
  onListsChanged,
  onClose
}: ListsModalProps) {
  const [tab, setTab] = useState<Tab>('browse');
  const [managingList, setManagingList] = useState<TreeListInfo | null>(null);

  // Create form: compact orthogonal Read & Write segmented controls
  const [readAccess, setReadAccess] = useState<ReadVisibility>('private_e2e');
  const [writeOption, setWriteOption] = useState<WriteOption>('allowlist');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [passSeats, setPassSeats] = useState('25');

  // Manage access (Private members, Public/Club editors, Club pass grants)
  const [peerInput, setPeerInput] = useState('');
  const [passInput, setPassInput] = useState('');
  const [inviteRole, setInviteRole] = useState<'editor' | 'reader'>('reader');

  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const resolveRecipientPubkey = async (raw: string): Promise<string> => {
    const trimmed = raw.trim();
    if (/^[1-9A-HJ-NP-Za-km-z]{44}$/.test(trimmed)) return trimmed;
    const prof = await fetchProfile(trimmed);
    if (!prof) {
      throw new Error(`Could not find user "${trimmed}". Use their @handle or 44-char key.`);
    }
    return prof.owner_pubkey;
  };

  const publishListUpdate = async (
    target: TreeListInfo,
    patch: {
      write_policy?: { mode: 'open' | 'owner_only' | 'allowlist' | 'nft_holders'; writers: string[] };
      members?: ListMemberEntry[];
      key_epoch?: number;
    }
  ): Promise<{ rev: number; sig: string; next: TreeListInfo }> => {
    const nextWritePolicy = patch.write_policy || {
      mode: target.write_policy?.mode || 'owner_only',
      writers: target.write_policy?.writers || []
    };
    const nextMembers = patch.members ?? target.members;
    const nextEpoch = patch.key_epoch ?? target.key_epoch;

    const data: Record<string, unknown> = {
      v: 1,
      list_id: target.list_id,
      rev: (target.rev || 1) + 1,
      prev_sig: target.tip_sig || null,
      owner_pubkey: identity.publicKey,
      ts: Date.now(),
      visibility: target.visibility,
      name: target.name,
      description: target.description || null,
      write_policy: nextWritePolicy,
      nft_gate: target.nft_gate || null
    };
    if (target.visibility === 'private_e2e') {
      data.key_epoch = nextEpoch || 1;
      data.members = nextMembers || [];
    }

    const sig = signCanonicalData(data, identity.privateKey);
    await submitSignedEnvelope({
      module: 'Entmoot',
      request: 'list_upsert',
      data,
      opt: { client: 'web-v1' },
      sig,
      access_hash: target.access_hash || null
    });

    const myEntry =
      target.visibility === 'private_e2e'
        ? (nextMembers || []).find((m) => m.pubkey === identity.publicKey)
        : null;

    const next: TreeListInfo = {
      ...target,
      rev: data.rev as number,
      tip_sig: sig,
      write_policy: nextWritePolicy,
      key_epoch: target.visibility === 'private_e2e' ? (data.key_epoch as number) : target.key_epoch,
      members: target.visibility === 'private_e2e' ? nextMembers || [] : [],
      my_wrapped_key: myEntry
        ? { wrapped_key: myEntry.wrapped_key, iv: myEntry.iv }
        : target.my_wrapped_key
    };
    return { rev: data.rev as number, sig, next };
  };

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
      const writeMode = toWritePolicyMode(readAccess, writeOption);
      const writePolicy = {
        mode: writeMode,
        writers: writeMode === 'allowlist' && readAccess !== 'private_e2e' ? [identity.publicKey] : []
      };

      if (readAccess === 'private_e2e') {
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
      } else if (readAccess === 'nft_gated') {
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
      }

      const data: Record<string, unknown> = {
        v: 1,
        list_id: listId,
        rev: 1,
        prev_sig: null,
        owner_pubkey: identity.publicKey,
        ts,
        visibility: readAccess,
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

  const handleChangeWriteMode = async (option: WriteOption) => {
    if (!managingList) return;
    setError(null);
    setStatus(null);
    setBusy(true);
    try {
      const vis = managingList.visibility as ReadVisibility;
      const mode = toWritePolicyMode(vis, option);
      const existingWriters = managingList.write_policy?.writers || [];
      const writers =
        mode === 'allowlist' && vis !== 'private_e2e'
          ? Array.from(new Set([identity.publicKey, ...existingWriters]))
          : existingWriters;

      let members = managingList.members;
      if (vis === 'private_e2e' && option === 'owner_only' && members) {
        members = members.map((m) =>
          m.pubkey === identity.publicKey ? m : { ...m, role: 'reader' as const }
        );
      }

      const { next } = await publishListUpdate(managingList, {
        write_policy: { mode, writers },
        members
      });
      setManagingList(next);
      setStatus('Write access updated on-chain.');
      onListsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update write access');
    } finally {
      setBusy(false);
    }
  };

  const handleGrantClubPass = async (e: Event) => {
    e.preventDefault();
    if (!managingList || managingList.visibility !== 'nft_gated') return;
    setError(null);
    setStatus(null);
    setBusy(true);
    try {
      const recipientPubkey = await resolveRecipientPubkey(passInput);
      const grant = {
        list_id: managingList.list_id,
        owner_pubkey: identity.publicKey,
        recipient_pubkey: recipientPubkey,
        quantity: 1,
        ts: Date.now()
      };
      const sig = signCanonicalData(grant, identity.privateKey);
      const res = await grantListPass(grant, sig);
      setManagingList({ ...managingList, pass_holders: res.pass_holders });
      setPassInput('');
      setStatus(`Sent Club Pass seat to ${shortKey(recipientPubkey)}.`);
      onListsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send Club Pass');
    } finally {
      setBusy(false);
    }
  };

  const handleAddWriter = async (e: Event) => {
    e.preventDefault();
    if (!managingList || managingList.visibility === 'private_e2e') return;
    setError(null);
    setStatus(null);
    setBusy(true);
    try {
      const targetPubkey = await resolveRecipientPubkey(peerInput);
      const existing = managingList.write_policy?.writers || [];
      if (existing.includes(targetPubkey) || targetPubkey === identity.publicKey) {
        throw new Error('This person already has write access.');
      }
      const writers = Array.from(new Set([identity.publicKey, ...existing, targetPubkey]));
      const { next } = await publishListUpdate(managingList, {
        write_policy: { mode: 'allowlist', writers }
      });
      setManagingList(next);
      setPeerInput('');
      setStatus(`Added ${shortKey(targetPubkey)} as an approved editor.`);
      onListsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add editor');
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveWriter = async (pubkeyToRemove: string) => {
    if (!managingList || managingList.visibility === 'private_e2e') return;
    setError(null);
    setStatus(null);
    setBusy(true);
    try {
      const writers = (managingList.write_policy?.writers || []).filter(
        (pk) => pk !== pubkeyToRemove
      );
      const { next } = await publishListUpdate(managingList, {
        write_policy: { mode: 'allowlist', writers }
      });
      setManagingList(next);
      setStatus(`Removed write access for ${shortKey(pubkeyToRemove)}.`);
      onListsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove editor');
    } finally {
      setBusy(false);
    }
  };

  const handleInvitePrivateMember = async (e: Event) => {
    e.preventDefault();
    if (!managingList || managingList.visibility !== 'private_e2e') return;
    setError(null);
    setStatus(null);
    setBusy(true);
    try {
      const targetPubkey = await resolveRecipientPubkey(peerInput);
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

      const effectiveRole =
        managingList.write_policy?.mode === 'owner_only' ? 'reader' : inviteRole;

      const nextMembers: ListMemberEntry[] = [
        ...existingMembers,
        {
          pubkey: targetPubkey,
          role: effectiveRole,
          wrapped_key: wrappedForPeer.wrapped_key,
          iv: wrappedForPeer.iv
        }
      ];

      const { next } = await publishListUpdate(managingList, { members: nextMembers });
      setManagingList(next);
      setPeerInput('');
      setStatus(`Invited ${shortKey(targetPubkey)} as ${effectiveRole}.`);
      onListsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invite failed');
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePrivateRole = async (member: ListMemberEntry) => {
    if (!managingList || managingList.visibility !== 'private_e2e') return;
    setError(null);
    setStatus(null);
    setBusy(true);
    try {
      const nextRole: 'editor' | 'reader' = member.role === 'editor' ? 'reader' : 'editor';
      const nextMembers = (managingList.members || []).map((m) =>
        m.pubkey === member.pubkey ? { ...m, role: nextRole } : m
      );
      const nextWriteMode =
        nextRole === 'editor' && managingList.write_policy?.mode === 'owner_only'
          ? 'allowlist'
          : managingList.write_policy?.mode || 'allowlist';
      const { next } = await publishListUpdate(managingList, {
        write_policy: { mode: nextWriteMode, writers: [] },
        members: nextMembers
      });
      setManagingList(next);
      setStatus(
        `${shortKey(member.pubkey)} is now ${nextRole === 'editor' ? 'an Editor' : 'Read-only'}.`
      );
      onListsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update role');
    } finally {
      setBusy(false);
    }
  };

  const handleRevokePrivateMember = async (pubkeyToRemove: string) => {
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
      const { next } = await publishListUpdate(managingList, {
        key_epoch: nextEpoch,
        members: rewrapped
      });
      setManagingList(next);
      setStatus(`Member removed and list rotated to key epoch v${nextEpoch}.`);
      onListsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove member');
    } finally {
      setBusy(false);
    }
  };

  const readersShortLabel = (vis: ReadVisibility) => {
    if (vis === 'nft_gated') return 'Pass Holders';
    if (vis === 'private_e2e') return 'All Members';
    return 'Everyone';
  };

  return (
    <div class="modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class="modal-card" style="max-width:480px" role="dialog" aria-label="Tree lists">
        <div style="display:flex; justify-content:space-between; align-items:center">
          <div>
            <h2 class="sheet-title">Tree Lists</h2>
            <div class="sheet-subtitle">Switch, overlay, or create map layers</div>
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
            onClick={() => {
              setError(null);
              setStatus(null);
              setTab('create');
            }}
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
              Access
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
              const isOverlaid = overlayListIds.includes(l.list_id);
              const isMine = l.owner_pubkey === identity.publicKey && l.list_id !== 'public';
              const canOverlay = !isSelected && l.has_access !== false;
              const writeSummary = getWriteAccessSummary(l);
              return (
                <div
                  key={l.list_id}
                  class="tree-card"
                  style={`flex-direction:column; gap:8px; border-color:${isSelected ? meta.pinColor : 'var(--hairline)'}; background:${isSelected ? meta.badgeBg : '#fff'}`}
                >
                  <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px">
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
                        Read: {meta.readLabel} · Write: {writeSummary}
                      </div>
                    </button>
                    <span
                      class="tag-pill"
                      style={`background:${meta.badgeBg}; color:${meta.badgeColor}; flex-shrink:0`}
                    >
                      {l.can_write === false ? 'Read-only' : meta.shortBadge}
                    </span>
                  </div>

                  <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; flex-wrap:wrap">
                    <div style="display:flex; gap:6px; align-items:center">
                      {canOverlay && (
                        <button
                          type="button"
                          class={`chip-btn${isOverlaid ? ' active' : ''}`}
                          style="min-height:30px; font-size:12px; padding:0 10px"
                          onClick={() => onToggleOverlay(l.list_id)}
                        >
                          {isOverlaid ? 'Overlaid on map' : '+ Overlay'}
                        </button>
                      )}
                      {l.has_access !== false && l.tree_count > 0 && (
                        <button
                          type="button"
                          class="chip-btn"
                          style="min-height:30px; font-size:12px; padding:0 10px"
                          onClick={() => onExportListCsv(l)}
                        >
                          <IconDownload size={12} />
                          <span>CSV</span>
                        </button>
                      )}
                      {l.visibility !== 'private_e2e' && (
                        <button
                          type="button"
                          class="chip-btn"
                          style="min-height:30px; font-size:12px; padding:0 10px"
                          onClick={() => onShareList(l)}
                        >
                          <IconShare size={12} />
                          <span>Share</span>
                        </button>
                      )}
                    </div>

                    {isMine && (
                      <button
                        type="button"
                        class="chip-btn"
                        style="min-height:30px; font-size:12px; padding:0 10px"
                        onClick={() => {
                          setManagingList(l);
                          setPeerInput('');
                          setPassInput('');
                          setStatus(null);
                          setError(null);
                          setTab('manage');
                        }}
                      >
                        Manage Access
                      </button>
                    )}
                  </div>

                  {l.visibility === 'nft_gated' && l.has_access === false && (
                    <div style="display:flex; align-items:center; gap:6px; font-size:12px; color:#6b3c0f">
                      <IconLock size={13} />
                      <span>Pass required — ask the owner for a Club Pass seat to unlock.</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {tab === 'create' && (
          <form style="display:flex; flex-direction:column; gap:13px" onSubmit={handleCreateList}>
            <div class="field">
              <label for="list-name">List Name</label>
              <input
                id="list-name"
                class="text-input"
                placeholder={
                  readAccess === 'private_e2e'
                    ? 'e.g. Secret Fig & Persimmon Groves'
                    : readAccess === 'nft_gated'
                      ? 'e.g. Bay Area Arborists Club'
                      : 'e.g. Neighborhood Heritage Oaks'
                }
                maxLength={120}
                value={name}
                onInput={(e) => setName((e.target as HTMLInputElement).value)}
              />
            </div>

            <div class="field">
              <label>Who can view (Read)</label>
              <div class="seg-group" role="radiogroup" aria-label="Read access">
                {(
                  [
                    { id: 'curated' as ReadVisibility, label: 'Everyone' },
                    { id: 'nft_gated' as ReadVisibility, label: 'Club Pass' },
                    { id: 'private_e2e' as ReadVisibility, label: 'Private' }
                  ]
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={readAccess === opt.id}
                    class={`seg-btn${readAccess === opt.id ? ' active' : ''}`}
                    onClick={() => setReadAccess(opt.id)}
                  >
                    <ListVisibilityIcon visibility={opt.id} size={13} />
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>
            </div>

            <div class="field">
              <label>Who can add &amp; edit (Write)</label>
              <div class="seg-group" role="radiogroup" aria-label="Write access">
                {(
                  [
                    { id: 'owner_only' as WriteOption, label: 'Only Me' },
                    { id: 'allowlist' as WriteOption, label: 'Editors' },
                    { id: 'readers' as WriteOption, label: readersShortLabel(readAccess) }
                  ]
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={writeOption === opt.id}
                    class={`seg-btn${writeOption === opt.id ? ' active' : ''}`}
                    onClick={() => setWriteOption(opt.id)}
                  >
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>
            </div>

            <div class="status-banner" style="font-size:12.5px">
              {describePermissions(readAccess, writeOption)}
            </div>

            <div class={readAccess === 'nft_gated' ? 'field-row' : 'field'}>
              <div class="field">
                <label for="list-desc">Description (optional)</label>
                <input
                  id="list-desc"
                  class="text-input"
                  placeholder="Short note"
                  maxLength={240}
                  value={description}
                  onInput={(e) => setDescription((e.target as HTMLInputElement).value)}
                />
              </div>
              {readAccess === 'nft_gated' && (
                <div class="field">
                  <label for="pass-seats">Pass Seats</label>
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
              )}
            </div>

            <button type="submit" class="btn-primary" disabled={busy}>
              {busy ? 'Creating & signing…' : 'Create List'}
            </button>
          </form>
        )}

        {tab === 'manage' && managingList && (
          <div style="display:flex; flex-direction:column; gap:12px">
            <div class="info-box">
              <strong style="display:flex; align-items:center; gap:6px">
                <ListVisibilityIcon visibility={managingList.visibility} size={14} />
                <span>
                  {managingList.name}
                  {managingList.visibility === 'private_e2e'
                    ? ` · Key Epoch v${managingList.key_epoch || 1}`
                    : ''}
                </span>
              </strong>
              Read: {getListMeta(managingList.visibility).readLabel} · Write:{' '}
              {getWriteAccessSummary(managingList)}
            </div>

            <div class="field">
              <label>Write Access Policy</label>
              <div class="seg-group">
                {(['owner_only', 'allowlist', 'readers'] as WriteOption[]).map((opt) => {
                  const active = fromWritePolicyMode(managingList.write_policy?.mode) === opt;
                  const label =
                    opt === 'owner_only'
                      ? 'Only Me'
                      : opt === 'allowlist'
                        ? 'Editors'
                        : readersShortLabel(managingList.visibility as ReadVisibility);
                  return (
                    <button
                      key={opt}
                      type="button"
                      class={`seg-btn${active ? ' active' : ''}`}
                      disabled={busy}
                      onClick={() => handleChangeWriteMode(opt)}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            {managingList.visibility === 'nft_gated' && (
              <div style="display:flex; flex-direction:column; gap:8px; padding-top:4px; border-top:1px solid var(--hairline)">
                <form style="display:flex; flex-direction:column; gap:8px" onSubmit={handleGrantClubPass}>
                  <div class="field">
                    <label for="pass-recipient">Send Club Pass Seat (@username or 44-char Key)</label>
                    <input
                      id="pass-recipient"
                      class="text-input"
                      placeholder="@alice or pubkey"
                      value={passInput}
                      onInput={(e) => setPassInput((e.target as HTMLInputElement).value)}
                    />
                  </div>
                  <button type="submit" class="btn-primary" disabled={busy || !passInput.trim()}>
                    {busy ? 'Sending Club Pass…' : 'Send Club Pass Seat'}
                  </button>
                </form>

                {managingList.pass_holders && managingList.pass_holders.length > 0 && (
                  <div style="display:flex; flex-direction:column">
                    {managingList.pass_holders.map((h) => (
                      <div key={h.pubkey} class="rev-item">
                        <span>
                          <strong>
                            {h.pubkey === identity.publicKey
                              ? 'You (Owner)'
                              : h.handle
                                ? `@${h.handle}`
                                : shortKey(h.pubkey)}
                          </strong>
                        </span>
                        <span>
                          {h.quantity} pass{h.quantity === '1' ? '' : 'es'}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {managingList.visibility !== 'private_e2e' &&
              managingList.write_policy?.mode === 'allowlist' && (
                <div style="display:flex; flex-direction:column; gap:8px; padding-top:4px; border-top:1px solid var(--hairline)">
                  <form style="display:flex; flex-direction:column; gap:8px" onSubmit={handleAddWriter}>
                    <div class="field">
                      <label for="writer-peer">Approve Editor (@username or 44-char Key)</label>
                      <input
                        id="writer-peer"
                        class="text-input"
                        placeholder="@alice or pubkey"
                        value={peerInput}
                        onInput={(e) => setPeerInput((e.target as HTMLInputElement).value)}
                      />
                    </div>
                    <button type="submit" class="btn-primary" disabled={busy || !peerInput.trim()}>
                      {busy ? 'Signing update…' : 'Add Approved Editor'}
                    </button>
                  </form>

                  <div style="display:flex; flex-direction:column">
                    {(managingList.write_policy.writers || []).map((pk) => (
                      <div key={pk} class="rev-item">
                        <span>
                          <strong>{pk === identity.publicKey ? 'You (Owner)' : shortKey(pk)}</strong> ·
                          Editor
                        </span>
                        {pk !== identity.publicKey && (
                          <button
                            type="button"
                            class="chip-btn chip-clear"
                            style="min-height:28px; font-size:12px"
                            disabled={busy}
                            onClick={() => handleRemoveWriter(pk)}
                          >
                            Remove
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

            {managingList.visibility === 'private_e2e' && (
              <>
                <form
                  style="display:flex; flex-direction:column; gap:8px"
                  onSubmit={handleInvitePrivateMember}
                >
                  <div class="field">
                    <label for="invite-peer">Invite Member (@username or 44-char Key)</label>
                    <div style="display:flex; gap:6px">
                      <input
                        id="invite-peer"
                        class="text-input"
                        placeholder="@alice or pubkey"
                        value={peerInput}
                        onInput={(e) => setPeerInput((e.target as HTMLInputElement).value)}
                      />
                      {managingList.write_policy?.mode !== 'owner_only' && (
                        <select
                          class="select-input"
                          style="width:116px; flex-shrink:0"
                          value={inviteRole}
                          onChange={(e) =>
                            setInviteRole((e.target as HTMLSelectElement).value as 'editor' | 'reader')
                          }
                        >
                          <option value="reader">Read-only</option>
                          <option value="editor">Editor</option>
                        </select>
                      )}
                    </div>
                  </div>
                  <button type="submit" class="btn-primary" disabled={busy || !peerInput.trim()}>
                    {busy ? 'Wrapping key & inviting…' : 'Invite Member'}
                  </button>
                </form>

                <div style="display:flex; flex-direction:column">
                  {(managingList.members || []).map((m) => (
                    <div key={m.pubkey} class="rev-item">
                      <span>
                        <strong>
                          {m.pubkey === identity.publicKey ? 'You' : shortKey(m.pubkey)}
                        </strong>{' '}
                        · {m.role === 'reader' ? 'Read-only' : m.role}
                      </span>
                      {m.pubkey !== identity.publicKey && (
                        <div style="display:flex; gap:6px">
                          {managingList.write_policy?.mode !== 'open' && (
                            <button
                              type="button"
                              class="chip-btn"
                              style="min-height:28px; font-size:12px"
                              disabled={busy}
                              onClick={() => handleTogglePrivateRole(m)}
                            >
                              {m.role === 'editor' ? 'Make Read-only' : 'Make Editor'}
                            </button>
                          )}
                          <button
                            type="button"
                            class="chip-btn chip-clear"
                            style="min-height:28px; font-size:12px"
                            disabled={busy}
                            onClick={() => handleRevokePrivateMember(m.pubkey)}
                          >
                            Remove
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
