import { isStorageKey } from './is-storage-key';

// A key that a migrated artifact carries names files where today's layout keeps them: an image's
// digest, or `<impId>/<checkpointId>`. A new artifact's key is its ID, which is one path segment.
export type ParsedStorageKey =
  | { readonly kind: 'artifact'; readonly key: string }
  | { readonly kind: 'legacy-image'; readonly digest: string }
  | {
      readonly kind: 'legacy-checkpoint';
      readonly impId: string;
      readonly checkpointId: string;
    };

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

// A digest is `sha256:<hex>` or `imp-<id>`, and a build hash or a template digest starts `imp-`.
// Each part that becomes a path segment is checked, so no key reaches outside the folder that holds it.
export function parseStorageKey(key: string): ParsedStorageKey {
  if (key.includes('/')) {
    const [impId, checkpointId, ...rest] = key.split('/');

    if (
      impId === undefined ||
      checkpointId === undefined ||
      rest.length > 0 ||
      !SEGMENT.test(impId) ||
      !SEGMENT.test(checkpointId) ||
      impId.includes('..') ||
      checkpointId.includes('..')
    ) {
      throw new Error(`${JSON.stringify(key)} is not a storage key`);
    }

    return { kind: 'legacy-checkpoint', impId, checkpointId };
  }

  if (key.includes(':') || key.startsWith('imp-')) {
    const hex = key.replace(/^sha256:/u, '');

    if (!SEGMENT.test(hex) || hex.includes('..')) {
      throw new Error(`${JSON.stringify(key)} is not a storage key`);
    }

    return { kind: 'legacy-image', digest: key };
  }

  if (!isStorageKey(key)) {
    throw new Error(`${JSON.stringify(key)} is not a storage key`);
  }

  return { kind: 'artifact', key };
}
