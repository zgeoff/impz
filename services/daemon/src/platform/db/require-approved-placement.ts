import { isDeepStrictEqual } from 'node:util';
import { formatImpRef } from '@impz/api';
import type { ImpAttributes } from '@impz/api';
import { buildConflictError } from '../errors/build-not-found-error';
import type { ImpRecord } from './list-imps';

// Refuses a write on an imp whose project or labels changed since the access check read them, so
// a write never lands on a placement that no grant was checked against.
export function requireApprovedPlacement(
  imp: Readonly<Pick<ImpRecord, 'project' | 'name' | 'labels'>>,
  approved: Readonly<Pick<ImpAttributes, 'project' | 'labels'>>,
): void {
  if (imp.project !== approved.project || !isDeepStrictEqual(imp.labels, approved.labels)) {
    const ref = formatImpRef(imp);

    throw buildConflictError(
      'imp',
      ref,
      `imp ${ref} changed its project or labels during the call; nothing was changed`,
    );
  }
}
