import { timingSafeEqual } from 'node:crypto';
import { sign } from './sign';

export function isValidSignature(
  key: string | Uint8Array,
  text: string,
  signature: string,
  encoding: 'base64url' | 'hex',
): boolean {
  const given = Buffer.from(signature);
  const expected = Buffer.from(sign(key, text).toString(encoding));

  return given.length === expected.length && timingSafeEqual(given, expected);
}
