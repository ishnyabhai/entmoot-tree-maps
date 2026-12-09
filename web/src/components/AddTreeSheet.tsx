import { useEffect, useState } from 'preact/hooks';
import {
  fetchSpeciesSuggestions,
  mediaUrl,
  submitSignedEnvelope,
  uploadEncryptedMediaBlob,
  uploadMediaBlob
} from '../lib/api';
import { normalizeTags, uuidv7 } from '../lib/canonical';
import {
  encryptMediaBytes,
  encryptTreePayload,
  sha256HexBytes,
  type ListKeyring
} from '../lib/crypto-e2e';
import { signCanonicalData, type LocalIdentity } from '../lib/identity';
import { getListMeta } from '../lib/list-meta';
import { processPhotoFile, type ProcessedPhoto } from '../lib/media';
import { enqueueOfflineTree, isLikelyNetworkError } from '../lib/offline-queue';
import type { SpeciesSuggestion, TreeListInfo, TreePhoto, TreeRecord } from '../lib/types';
import {
  IconCamera,
  IconChevron,
  IconClose,
  IconCrosshair,
  ListVisibilityIcon
} from './Icons';

interface AddTreeSheetProps {
  identity: LocalIdentity;
  coords: { lat: number; lng: number };
  gpsAccuracyM: number | null;
  activeList: TreeListInfo | null;
  activeListKey: ListKeyring | null;
  editingTree: TreeRecord | null;
  onSnapCoords: (lat: number, lng: number) => void;
  onSuccess: (treeId: string, action: 'created' | 'updated') => void;
  onQueuedOffline: () => void;
  onClose: () => void;
}

export function AddTreeSheet({
  identity,
  coords,
  gpsAccuracyM,
  activeList,
  activeListKey,
  editingTree,
  onSnapCoords,
  onSuccess,
  onQueuedOffline,
  onClose
}: AddTreeSheetProps) {
  const listId = editingTree ? editingTree.list_id : activeList?.list_id || 'public';
  const targetVisibility = editingTree
    ? editingTree.visibility
    : ((activeList?.visibility || 'public') as TreeRecord['visibility']);
  const isPrivateList = targetVisibility === 'private_e2e';
  const listMeta = getListMeta(targetVisibility);
  const [name, setName] = useState(editingTree?.name || '');
  const initialQty =
    Number.isInteger(Number(editingTree?.payload?.attrs?.quantity)) &&
    Number(editingTree?.payload?.attrs?.quantity) > 1
      ? Number(editingTree?.payload?.attrs?.quantity)
      : 1;
  const [isGroup, setIsGroup] = useState(initialQty > 1);
  const [quantityRaw, setQuantityRaw] = useState(initialQty > 1 ? String(initialQty) : '2');
  const [speciesCommon, setSpeciesCommon] = useState(editingTree?.species_common || '');
  const [speciesSci, setSpeciesSci] = useState(editingTree?.species_scientific || '');
  const [description, setDescription] = useState(editingTree?.description || '');
  const [tagsRaw, setTagsRaw] = useState((editingTree?.payload?.tags || []).join(', '));
  const [dbhCm, setDbhCm] = useState(
    editingTree?.payload?.attrs?.dbh_cm != null ? String(editingTree.payload.attrs.dbh_cm) : ''
  );
  const [heightM, setHeightM] = useState(
    editingTree?.payload?.attrs?.height_m != null ? String(editingTree.payload.attrs.height_m) : ''
  );
  const [health, setHealth] = useState(String(editingTree?.payload?.attrs?.health || 'good'));
  const [fruiting, setFruiting] = useState(Boolean(editingTree?.payload?.attrs?.fruiting));
  const [showDetails, setShowDetails] = useState(
    Boolean(
      editingTree?.payload?.tags?.length ||
        editingTree?.payload?.attrs?.dbh_cm != null ||
        editingTree?.payload?.attrs?.height_m != null ||
        editingTree?.payload?.attrs?.fruiting
    )
  );

  const [existingPhotos, setExistingPhotos] = useState<TreePhoto[]>(
    editingTree?.payload?.photos || []
  );
  const [newPhotos, setNewPhotos] = useState<ProcessedPhoto[]>([]);
  const [exifSuggestion, setExifSuggestion] = useState<{ lat: number; lng: number } | null>(null);
  const [speciesSuggestions, setSpeciesSuggestions] = useState<SpeciesSuggestion[]>([]);
  const [busyStatus, setBusyStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchSpeciesSuggestions('', 40)
      .then((res) => setSpeciesSuggestions(res.items))
      .catch(() => {});
  }, []);

  useEffect(() => {
    return () => {
      for (const p of newPhotos) {
        URL.revokeObjectURL(p.previewUrl);
      }
    };
  }, []);

  const handleFileSelect = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    const files = Array.from(input.files || []);
    input.value = '';
    if (files.length === 0) return;

    const remaining = Math.max(0, 8 - existingPhotos.length - newPhotos.length);
    const batch = files.slice(0, remaining);
    setError(null);
    setBusyStatus('Compressing & stripping EXIF from photo…');

    try {
      const processed: ProcessedPhoto[] = [];
      for (const f of batch) {
        const p = await processPhotoFile(f);
        processed.push(p);
        if (p.exifGps && !exifSuggestion && !editingTree) {
          setExifSuggestion(p.exifGps);
        }
      }
      setNewPhotos((prev) => [...prev, ...processed]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Photo processing failed');
    } finally {
      setBusyStatus(null);
    }
  };

  const removeNewPhoto = (idx: number) => {
    setNewPhotos((prev) => {
      const target = prev[idx];
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((_, i) => i !== idx);
    });
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (busyStatus) return;
    setError(null);

    if (!name.trim() && !speciesCommon.trim() && !speciesSci.trim()) {
      setError('Enter at least a tree name or species so others can search for it.');
      return;
    }

    const parsedQty = isGroup ? Math.floor(Number(quantityRaw)) : 1;
    if (isGroup && (!Number.isInteger(parsedQty) || parsedQty < 2 || parsedQty > 100_000)) {
      setError('Enter a group quantity between 2 and 100,000 trees.');
      return;
    }

    const attrs: Record<string, unknown> = {
      health,
      fruiting
    };
    if (isGroup && parsedQty > 1) {
      attrs.quantity = parsedQty;
    }
    if (dbhCm.trim() && Number.isFinite(Number(dbhCm))) {
      attrs.dbh_cm = Number(dbhCm);
    }
    if (heightM.trim() && Number.isFinite(Number(heightM))) {
      attrs.height_m = Number(heightM);
    }

    const treeId = editingTree ? editingTree.tree_id : uuidv7();
    const rev = editingTree ? editingTree.rev + 1 : 1;
    const prevSig = editingTree ? editingTree.tip_sig : null;

    const basePlaintext = {
      lat: Number(coords.lat.toFixed(6)),
      lng: Number(coords.lng.toFixed(6)),
      gps_accuracy_m: gpsAccuracyM != null ? Number(gpsAccuracyM.toFixed(1)) : null,
      name: name.trim() || null,
      species_common: speciesCommon.trim() || null,
      species_scientific: speciesSci.trim() || null,
      description: description.trim() || null,
      attrs,
      photos: [...existingPhotos],
      tags: normalizeTags(tagsRaw)
    };

    const queueForOffline = async () => {
      await enqueueOfflineTree({
        id: uuidv7(),
        createdAt: Date.now(),
        treeId,
        rev,
        prevSig,
        listId,
        visibility: targetVisibility,
        accessHash: activeList?.access_hash || null,
        plaintextPayload: basePlaintext,
        newPhotos: newPhotos.map((p) => ({
          displayBytes: p.displayBytes,
          thumbBytes: p.thumbBytes,
          displaySha256: p.displaySha256,
          thumbSha256: p.thumbSha256,
          w: p.w,
          h: p.h,
          mime: p.mime
        }))
      });
      onQueuedOffline();
    };

    if (!navigator.onLine) {
      setBusyStatus('Saving to offline field queue…');
      await queueForOffline();
      return;
    }

    try {
      const uploadedPhotos: TreePhoto[] = [...existingPhotos];

      if (newPhotos.length > 0) {
        if (isPrivateList) {
          if (!activeListKey) throw new Error('Private list encryption key is unavailable.');
          setBusyStatus(`Encrypting & uploading ${newPhotos.length} private photo(s)…`);
          for (const p of newPhotos) {
            const encDisplay = await encryptMediaBytes(p.displayBytes, activeListKey);
            const encThumb = await encryptMediaBytes(p.thumbBytes, activeListKey);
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
          }
        } else {
          setBusyStatus(`Uploading ${newPhotos.length} compressed photo(s)…`);
          for (const p of newPhotos) {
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
      }

      const plaintextPayload = {
        ...basePlaintext,
        photos: uploadedPhotos
      };

      let wirePayload: unknown = plaintextPayload;
      if (isPrivateList) {
        if (!activeListKey) throw new Error('Private list encryption key is unavailable.');
        setBusyStatus('Encrypting tree location & notes on device…');
        wirePayload = await encryptTreePayload(plaintextPayload, activeListKey);
      }

      const data = {
        v: 1,
        tree_id: treeId,
        rev,
        prev_sig: prevSig,
        list_id: listId,
        author_pubkey: identity.publicKey,
        ts: Date.now(),
        visibility: targetVisibility,
        payload: wirePayload
      };

      setBusyStatus('Signing & broadcasting to Saito…');
      const sig = signCanonicalData(data, identity.privateKey);
      const envelope = {
        module: 'Entmoot',
        request: 'tree_upsert',
        data,
        opt: { client: 'web-v1' },
        sig,
        access_hash: activeList?.access_hash || null
      };

      await submitSignedEnvelope(envelope);
      onSuccess(treeId, editingTree ? 'updated' : 'created');
    } catch (err) {
      if (isLikelyNetworkError(err)) {
        try {
          await queueForOffline();
          return;
        } catch {
          // fall through to show original error
        }
      }
      setError(err instanceof Error ? err.message : 'Failed to publish tree');
      setBusyStatus(null);
    }
  };

  return (
    <aside class="sheet" aria-label={editingTree ? 'Edit tree' : 'Add tree'}>
      <div class="sheet-handle" />
      <div class="sheet-header">
        <div>
          <h2 class="sheet-title">{editingTree ? 'Edit Tree' : 'Add Tree'}</h2>
          <div class="sheet-subtitle">
            {coords.lat.toFixed(5)}, {coords.lng.toFixed(5)}
            {gpsAccuracyM != null ? ` (±${Math.round(gpsAccuracyM)}m)` : ''}
          </div>
        </div>
        <button class="icon-btn" type="button" aria-label="Close form" onClick={onClose}>
          <IconClose size={16} />
        </button>
      </div>

      <form id="add-tree-form" class="sheet-body" onSubmit={handleSubmit}>
        <div
          class="status-banner"
          style={`display:flex; align-items:flex-start; gap:10px; background:${listMeta.badgeBg}; color:${listMeta.badgeColor}; border:1px solid var(--hairline)`}
        >
          <span style="margin-top:2px; flex-shrink:0">
            <ListVisibilityIcon visibility={targetVisibility} size={15} />
          </span>
          <div>
            <div style="font-weight:600; font-size:13px">
              {editingTree ? 'Saving to' : 'Adding to'} {activeList?.name || 'Public Map'}
            </div>
            <div style="font-size:12px; opacity:0.84; margin-top:2px">{listMeta.postingNotice}</div>
          </div>
        </div>
        {error && <div class="error-banner">{error}</div>}
        {busyStatus && <div class="status-banner">{busyStatus}</div>}

        <div class="field">
          <label>Photos (compressed locally, EXIF stripped)</label>
          {existingPhotos.length + newPhotos.length > 0 && (
            <div class="photo-preview-grid">
              {existingPhotos.map((p, i) => (
                <div key={p.sha256} class="photo-preview-item">
                  <img src={mediaUrl(p.thumb_sha256)} alt="Existing tree" />
                  <button
                    type="button"
                    class="photo-remove-btn"
                    aria-label="Remove photo"
                    onClick={() => setExistingPhotos((prev) => prev.filter((_, idx) => idx !== i))}
                  >
                    <IconClose size={12} />
                  </button>
                </div>
              ))}
              {newPhotos.map((p, i) => (
                <div key={p.displaySha256} class="photo-preview-item">
                  <img src={p.previewUrl} alt="New tree preview" />
                  <button
                    type="button"
                    class="photo-remove-btn"
                    aria-label="Remove photo"
                    onClick={() => removeNewPhoto(i)}
                  >
                    <IconClose size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          {existingPhotos.length + newPhotos.length < 8 && (
            <label class="btn-secondary" style="cursor:pointer">
              <IconCamera size={16} />
              <span>Add Photo</span>
              <input
                type="file"
                accept="image/*,.heic,.heif"
                multiple
                style="display:none"
                onChange={handleFileSelect}
              />
            </label>
          )}
          {exifSuggestion && (
            <button
              type="button"
              class="chip-btn"
              style="margin-top:4px; align-self:flex-start"
              onClick={() => {
                onSnapCoords(exifSuggestion.lat, exifSuggestion.lng);
                setExifSuggestion(null);
              }}
            >
              <IconCrosshair size={14} />
              <span>
                Use photo GPS ({exifSuggestion.lat.toFixed(4)}, {exifSuggestion.lng.toFixed(4)})
              </span>
            </button>
          )}
        </div>

        <div class="field">
          <label for="tree-name">{isGroup ? 'Group / Grove Name (optional)' : 'Tree Name (optional)'}</label>
          <input
            id="tree-name"
            class="text-input"
            placeholder={isGroup ? 'e.g. Creekside Oak Grove' : 'e.g. Grandmother Oak'}
            maxLength={120}
            value={name}
            onInput={(e) => setName((e.target as HTMLInputElement).value)}
          />
        </div>

        <div class="field">
          <label>Pin Type</label>
          <div style="display:flex; gap:8px; align-items:center">
            <div class="seg-group" style="grid-template-columns:1fr 1fr; flex:1" role="radiogroup" aria-label="Single tree or group">
              <button
                type="button"
                role="radio"
                aria-checked={!isGroup}
                class={`seg-btn${!isGroup ? ' active' : ''}`}
                onClick={() => setIsGroup(false)}
              >
                Single tree
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={isGroup}
                class={`seg-btn${isGroup ? ' active' : ''}`}
                onClick={() => setIsGroup(true)}
              >
                Group / grove
              </button>
            </div>
            {isGroup && (
              <input
                id="tree-quantity"
                class="text-input"
                type="number"
                inputMode="numeric"
                min="2"
                max="100000"
                aria-label="Number of trees in group"
                placeholder="Qty"
                style="width:92px; flex-shrink:0"
                value={quantityRaw}
                onInput={(e) => setQuantityRaw((e.target as HTMLInputElement).value)}
              />
            )}
          </div>
        </div>

        <div class="field-row">
          <div class="field">
            <label for="species-com">Common Species</label>
            <input
              id="species-com"
              class="text-input"
              list="species-common-list"
              placeholder="Coast Live Oak"
              maxLength={120}
              value={speciesCommon}
              onInput={(e) => {
                const val = (e.target as HTMLInputElement).value;
                setSpeciesCommon(val);
                if (!speciesSci.trim()) {
                  const match = speciesSuggestions.find(
                    (s) => s.species_common && s.species_common.toLowerCase() === val.trim().toLowerCase()
                  );
                  if (match?.species_scientific) setSpeciesSci(match.species_scientific);
                }
              }}
            />
            <datalist id="species-common-list">
              {speciesSuggestions
                .filter((s) => s.species_common)
                .map((s) => (
                  <option
                    key={`c-${s.species_common}-${s.species_scientific || ''}`}
                    value={s.species_common!}
                  >
                    {s.species_scientific ? `${s.species_scientific} (${s.count})` : `(${s.count})`}
                  </option>
                ))}
            </datalist>
          </div>
          <div class="field">
            <label for="species-sci">Scientific Name</label>
            <input
              id="species-sci"
              class="text-input"
              list="species-sci-list"
              placeholder="Quercus agrifolia"
              maxLength={120}
              value={speciesSci}
              onInput={(e) => {
                const val = (e.target as HTMLInputElement).value;
                setSpeciesSci(val);
                if (!speciesCommon.trim()) {
                  const match = speciesSuggestions.find(
                    (s) =>
                      s.species_scientific &&
                      s.species_scientific.toLowerCase() === val.trim().toLowerCase()
                  );
                  if (match?.species_common) setSpeciesCommon(match.species_common);
                }
              }}
            />
            <datalist id="species-sci-list">
              {speciesSuggestions
                .filter((s) => s.species_scientific)
                .map((s) => (
                  <option
                    key={`s-${s.species_scientific}-${s.species_common || ''}`}
                    value={s.species_scientific!}
                  >
                    {s.species_common ? `${s.species_common} (${s.count})` : `(${s.count})`}
                  </option>
                ))}
            </datalist>
          </div>
        </div>

        <div class="field">
          <label for="tree-desc">Notes &amp; Observations</label>
          <textarea
            id="tree-desc"
            class="text-area"
            placeholder="Canopy, wildlife, landmarks, access notes…"
            maxLength={2000}
            value={description}
            onInput={(e) => setDescription((e.target as HTMLTextAreaElement).value)}
          />
        </div>

        <button
          type="button"
          class="disclosure-btn"
          aria-expanded={showDetails}
          onClick={() => setShowDetails((v) => !v)}
        >
          <span>More details (tags, trunk, health)</span>
          <span
            style={`display:inline-flex; transition:transform 0.15s ease; transform:rotate(${showDetails ? '180deg' : '0deg'})`}
          >
            <IconChevron size={15} />
          </span>
        </button>

        {showDetails && (
          <>
            <div class="field">
              <label for="tree-tags">Tags (comma separated)</label>
              <input
                id="tree-tags"
                class="text-input"
                placeholder="heritage, shade, fruiting"
                value={tagsRaw}
                onInput={(e) => setTagsRaw((e.target as HTMLInputElement).value)}
              />
            </div>

            <div class="field-row">
              <div class="field">
                <label for="tree-dbh">Trunk DBH (cm)</label>
                <input
                  id="tree-dbh"
                  class="text-input"
                  type="number"
                  inputMode="decimal"
                  min="0"
                  placeholder="e.g. 120"
                  value={dbhCm}
                  onInput={(e) => setDbhCm((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="field">
                <label for="tree-height">Height (m)</label>
                <input
                  id="tree-height"
                  class="text-input"
                  type="number"
                  inputMode="decimal"
                  min="0"
                  placeholder="e.g. 18"
                  value={heightM}
                  onInput={(e) => setHeightM((e.target as HTMLInputElement).value)}
                />
              </div>
            </div>

            <div class="field-row">
              <div class="field">
                <label for="tree-health">Health</label>
                <select
                  id="tree-health"
                  class="select-input"
                  value={health}
                  onChange={(e) => setHealth((e.target as HTMLSelectElement).value)}
                >
                  <option value="excellent">Excellent</option>
                  <option value="good">Good</option>
                  <option value="fair">Fair</option>
                  <option value="poor">Poor</option>
                  <option value="dead">Dead / Snag</option>
                </select>
              </div>
              <div class="field" style="justify-content:flex-end">
                <label style="display:flex; align-items:center; gap:8px; min-height:44px; cursor:pointer">
                  <input
                    type="checkbox"
                    checked={fruiting}
                    onChange={(e) => setFruiting((e.target as HTMLInputElement).checked)}
                  />
                  Currently fruiting
                </label>
              </div>
            </div>
          </>
        )}

      </form>

      <div class="sheet-footer">
        <button type="button" class="btn-secondary" onClick={onClose} disabled={Boolean(busyStatus)}>
          Cancel
        </button>
        <button type="submit" form="add-tree-form" class="btn-primary btn-grow" disabled={Boolean(busyStatus)}>
          {busyStatus ? 'Publishing…' : editingTree ? 'Save Edit' : 'Publish Tree'}
        </button>
      </div>
    </aside>
  );
}
