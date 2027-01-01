import { timingSafeEqual } from 'node:crypto';
import { sign } from './sign';

// Takes the signature as base64url, the form the session cookie holds.
export function isValidSignature(key: Uint8Array, text: string, signature: string): boolean {
  const given = Buffer.from(signature);
  const expected = Buffer.from(sign(key, text).toString('base64url'));

  return given.length === expected.length && timingSafeEqual(given, expected);
}
