import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

export interface PowChallenge {
  algorithm: 'SHA-256';
  challenge: string;
  maxnumber: number;
  salt: string;
  signature: string;
}

/**
 * Solves an ALTCHA-compatible SHA-256 PoW challenge in non-blocking chunks so
 * mobile UI animations stay smooth. Uses pure-JS SHA-256 so it works on both
 * HTTPS and local LAN HTTP testing.
 */
export async function solvePowChallenge(ch: PowChallenge): Promise<string> {
  const encoder = new TextEncoder();
  const CHUNK = 2500;

  for (let start = 0; start <= ch.maxnumber; start += CHUNK) {
    const end = Math.min(start + CHUNK - 1, ch.maxnumber);
    for (let n = start; n <= end; n++) {
      const digest = bytesToHex(sha256(encoder.encode(`${ch.salt}${n}`)));
      if (digest === ch.challenge) {
        const payload = JSON.stringify({
          algorithm: ch.algorithm,
          challenge: ch.challenge,
          number: n,
          salt: ch.salt,
          signature: ch.signature
        });
        return btoa(payload);
      }
    }
    // Yield to browser paint loop between chunks
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error('Could not solve anti-spam challenge');
}
