import {
  LEGACY_SLEEP_NAME,
  SLEEP_STAGE_PREFIX,
  TEMPLATES_NAME,
  TEMPLATE_STAGE_PREFIX,
} from './constants';
import { isStorageKey } from './is-storage-key';
import type { ParsedStorageKey } from './types';

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

// a folder of the templates folder may start with a dot, as the work folder of a build does
const TEMPLATE_SEGMENT = /^\.?[A-Za-z0-9][A-Za-z0-9._-]*$/u;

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
      !(impId === TEMPLATES_NAME ? TEMPLATE_SEGMENT : SEGMENT).test(checkpointId) ||
      impId.includes('..') ||
      checkpointId.includes('..')
    ) {
      throw new Error(`${JSON.stringify(key)} is not a storage key`);
    }

    // the first segment of a template's key is reserved, so no imp's checkpoint reads as one
    if (impId === TEMPLATES_NAME) {
      return checkpointId.startsWith(TEMPLATE_STAGE_PREFIX)
        ? { kind: 'template-stage', buildId: checkpointId.slice(TEMPLATE_STAGE_PREFIX.length) }
        : { kind: 'legacy-template', key: checkpointId };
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
