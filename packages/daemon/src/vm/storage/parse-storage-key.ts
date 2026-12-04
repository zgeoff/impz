import { isStorageKey } from './is-storage-key';

// A key that a migrated artifact carries names files where today's layout keeps them: an image's
// digest, `<impId>/<checkpointId>`, `<impId>/sleep` for an imp's sleep memory, or
// `<impId>/stage-<operationId>` for the folder that a sleep writes into. A new key is its ID.
export type ParsedStorageKey =
  | { readonly kind: 'artifact'; readonly key: string }
  | { readonly kind: 'legacy-image'; readonly digest: string }
  | {
      readonly kind: 'legacy-checkpoint';
      readonly impId: string;
      readonly checkpointId: string;
    }

  // the files of an imp's sleep memory, where its snapshot folder keeps them
  | { readonly kind: 'legacy-sleep'; readonly impId: string }

  // The folder in an imp's snapshot folder that a sleep's snapshot is written into, where the imp's
  // jail can reach it, until the sleep commits it as an artifact.
  | { readonly kind: 'sleep-stage'; readonly impId: string; readonly operationId: string };

// a checkpoint's ID always carries a prefix, so no checkpoint takes either name
const LEGACY_SLEEP_NAME = 'sleep';
const SLEEP_STAGE_PREFIX = 'stage-';
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

export function buildLegacySleepKey(impId: string): string {
  return `${impId}/${LEGACY_SLEEP_NAME}`;
}

export function buildSleepStageKey(impId: string, operationId: string): string {
  return `${impId}/${SLEEP_STAGE_PREFIX}${operationId}`;
}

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

    if (checkpointId === LEGACY_SLEEP_NAME) {
      return { kind: 'legacy-sleep', impId };
    }

    if (checkpointId.startsWith(SLEEP_STAGE_PREFIX)) {
      return {
        kind: 'sleep-stage',
        impId,
        operationId: checkpointId.slice(SLEEP_STAGE_PREFIX.length),
      };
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
