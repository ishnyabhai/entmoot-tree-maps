'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sha256Hex } = require('./crypto');

const MAX_MEDIA_BYTES = 2 * 1024 * 1024; // 2 MiB hard ceiling (compressed 1280px WebP/JPEG is ~140 KB)
const RE_HEX_64 = /^[0-9a-f]{64}$/;

const MAGIC_TYPES = [
  {
    mime: 'image/webp',
    ext: 'webp',
    match: (buf) =>
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
  },
  {
    mime: 'image/jpeg',
    ext: 'jpg',
    match: (buf) => buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
  },
  {
    mime: 'image/png',
    ext: 'png',
    match: (buf) =>
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
  }
];

function detectImageType(buf) {
  for (const t of MAGIC_TYPES) {
    if (t.match(buf)) {
      return { mime: t.mime, ext: t.ext };
    }
  }
  return null;
}

/**
 * Content-addressed flat binary media store on VPS disk.
 * Layout: <baseDir>/<ab>/<cd>/<sha256>.<ext>
 */
class MediaStore {
  constructor(baseDir) {
    this.baseDir = baseDir;
    fs.mkdirSync(baseDir, { recursive: true });
  }

  _dirForHash(hash) {
    return path.join(this.baseDir, hash.slice(0, 2), hash.slice(2, 4));
  }

  /**
   * Store a compressed binary photo blob, validating magic bytes and optional expected sha256.
   */
  put(buffer, expectedSha256 = null) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      return { ok: false, error: 'empty media payload' };
    }
    if (buffer.length > MAX_MEDIA_BYTES) {
      return { ok: false, error: `media exceeds ${MAX_MEDIA_BYTES} byte limit` };
    }

    const detected = detectImageType(buffer);
    if (!detected) {
      return { ok: false, error: 'unsupported image format (must be WebP, JPEG, or PNG)' };
    }

    const actualHash = sha256Hex(buffer);
    if (expectedSha256 && expectedSha256 !== actualHash) {
      return { ok: false, error: 'sha256 mismatch between header and uploaded bytes' };
    }

    const dir = this._dirForHash(actualHash);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `${actualHash}.${detected.ext}`);

    if (!fs.existsSync(filePath)) {
      // Atomic write via temp file in same directory
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, buffer);
      fs.renameSync(tmpPath, filePath);
    }

    return {
      ok: true,
      sha256: actualHash,
      mime: detected.mime,
      bytes: buffer.length,
      filePath
    };
  }

  /**
   * Store an opaque client-encrypted binary blob (AES-256-GCM ciphertext for Tier 2 private lists).
   * Server never inspects plaintext pixels; integrity is enforced via SHA-256 content hash.
   */
  putEncrypted(buffer, expectedSha256 = null) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 28) {
      return { ok: false, error: 'encrypted media payload too small' };
    }
    if (buffer.length > MAX_MEDIA_BYTES + 64) {
      return { ok: false, error: `encrypted media exceeds ${MAX_MEDIA_BYTES} byte limit` };
    }
    const actualHash = sha256Hex(buffer);
    if (expectedSha256 && expectedSha256 !== actualHash) {
      return { ok: false, error: 'sha256 mismatch between header and uploaded ciphertext' };
    }

    const dir = path.join(this.baseDir, 'enc', actualHash.slice(0, 2), actualHash.slice(2, 4));
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `${actualHash}.bin`);
    if (!fs.existsSync(filePath)) {
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, buffer);
      fs.renameSync(tmpPath, filePath);
    }

    return {
      ok: true,
      sha256: actualHash,
      mime: 'application/octet-stream',
      bytes: buffer.length,
      filePath
    };
  }

  locateEncrypted(hash) {
    if (typeof hash !== 'string' || !RE_HEX_64.test(hash)) {
      return null;
    }
    const candidate = path.join(this.baseDir, 'enc', hash.slice(0, 2), hash.slice(2, 4), `${hash}.bin`);
    if (fs.existsSync(candidate)) {
      return { filePath: candidate, mime: 'application/octet-stream' };
    }
    return null;
  }

  /**
   * Look up a stored media blob by its 64-char lowercase hex SHA-256 digest.
   */
  locate(hash) {
    if (typeof hash !== 'string' || !RE_HEX_64.test(hash)) {
      return null;
    }
    const dir = this._dirForHash(hash);
    for (const t of MAGIC_TYPES) {
      const candidate = path.join(dir, `${hash}.${t.ext}`);
      if (fs.existsSync(candidate)) {
        return { filePath: candidate, mime: t.mime };
      }
    }
    return null;
  }
}

module.exports = {
  MediaStore,
  detectImageType,
  MAX_MEDIA_BYTES
};
