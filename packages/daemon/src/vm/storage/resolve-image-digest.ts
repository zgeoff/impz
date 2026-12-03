import type { ImageDigest } from './storage-backend';

export function resolveImageDigest(digest: ImageDigest): string {
  return typeof digest === 'string' ? digest : digest();
}
