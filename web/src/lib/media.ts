import exifr from 'exifr';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

export interface ProcessedPhoto {
  displayBytes: Uint8Array;
  displaySha256: string;
  thumbBytes: Uint8Array;
  thumbSha256: string;
  w: number;
  h: number;
  mime: 'image/webp' | 'image/jpeg';
  previewUrl: string;
  exifGps: { lat: number; lng: number } | null;
}

let webpSupportedCache: boolean | null = null;
function supportsWebpEncode(): boolean {
  if (webpSupportedCache !== null) return webpSupportedCache;
  const c = document.createElement('canvas');
  c.width = 2;
  c.height = 2;
  webpSupportedCache = c.toDataURL('image/webp').startsWith('data:image/webp');
  return webpSupportedCache;
}

async function decodeImage(file: File): Promise<{ source: ImageBitmap | HTMLImageElement; w: number; h: number; close: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      // imageOrientation: 'from-image' bakes EXIF orientation upright
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return { source: bmp, w: bmp.width, h: bmp.height, close: () => bmp.close() };
    } catch {
      // Fall through to <img> decoding
    }
  }

  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode image format (try JPEG/PNG/WebP or Safari for HEIC)'));
      el.src = url;
    });
    return {
      source: img,
      w: img.naturalWidth,
      h: img.naturalHeight,
      close: () => URL.revokeObjectURL(url)
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

async function renderScaled(
  source: ImageBitmap | HTMLImageElement,
  srcW: number,
  srcH: number,
  maxDim: number,
  mime: 'image/webp' | 'image/jpeg',
  quality: number
): Promise<{ bytes: Uint8Array; w: number; h: number }> {
  const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');

  // Re-encoding via Canvas automatically strips 100% of EXIF/GPS blocks fail-closed
  ctx.drawImage(source, 0, 0, w, h);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Image encoding failed'))),
      mime,
      quality
    );
  });

  const buf = new Uint8Array(await blob.arrayBuffer());
  return { bytes: buf, w, h };
}

/**
 * Client-side mobile photo pipeline:
 * 1. Extract optional EXIF GPS fallback (gallery photos only; iOS camera capture strips EXIF).
 * 2. Decode upright and downscale to max 1280px display + 320px thumbnail.
 * 3. Re-encode to WebP (or JPEG fallback), stripping all EXIF/GPS metadata fail-closed.
 * 4. Compute SHA-256 digests over the exact binary bytes.
 */
export async function processPhotoFile(file: File): Promise<ProcessedPhoto> {
  let exifGps: { lat: number; lng: number } | null = null;
  try {
    const gps = await exifr.gps(file);
    if (gps && Number.isFinite(gps.latitude) && Number.isFinite(gps.longitude)) {
      exifGps = { lat: gps.latitude, lng: gps.longitude };
    }
  } catch {
    exifGps = null;
  }

  const decoded = await decodeImage(file);
  const mime: 'image/webp' | 'image/jpeg' = supportsWebpEncode() ? 'image/webp' : 'image/jpeg';

  try {
    const display = await renderScaled(decoded.source, decoded.w, decoded.h, 1280, mime, 0.82);
    const thumb = await renderScaled(decoded.source, decoded.w, decoded.h, 320, mime, 0.75);

    const displaySha256 = bytesToHex(sha256(display.bytes));
    const thumbSha256 = bytesToHex(sha256(thumb.bytes));
    const previewUrl = URL.createObjectURL(new Blob([display.bytes as BlobPart], { type: mime }));

    return {
      displayBytes: display.bytes,
      displaySha256,
      thumbBytes: thumb.bytes,
      thumbSha256,
      w: display.w,
      h: display.h,
      mime,
      previewUrl,
      exifGps
    };
  } finally {
    decoded.close();
  }
}
