import { isDeepStrictEqual } from 'node:util';
import type { ImpAttributes } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { LiveCredential } from '../../platform/db/types';
import { buildSourceChangedError } from './build-source-changed-error';
import { requireCopySource } from './require-copy-source';

// Refuses a source that is gone, or has other rights to it, since it was copied
export function requireSameCopySource(
  target: Readonly<ImpTarget>,
  imp: ImpRecord | undefined,
  copied: Readonly<Pick<ImpAttributes, 'project' | 'labels'>>,
  live: LiveCredential | undefined,
): void {
  if (imp === undefined) {
    throw buildSourceChangedError(target);
  }

  const current = requireCopySource(target, imp, live);

  if (current.project !== copied.project || !isDeepStrictEqual(current.labels, copied.labels)) {
    throw buildSourceChangedError(target);
  }
}
