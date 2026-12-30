import { isDeepStrictEqual } from 'node:util';
import type { ImpAttributes } from '@impz/api';
import { ImpClaimError } from '../../core/claims/imp-claim-error';
import type { ImpRecord } from '../../platform/db/list-imps';
import { formatImpTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import type { LiveCredential } from '../../platform/db/types';
import {
  buildConflictError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { requireImpChange } from '../../services/access/principal/require-imp-change';

// Refuses a copy of the imp that its claim or the caller's rights bar. No credential means that
// impd itself makes the copy.
export function requireCopySource(
  target: Readonly<ImpTarget>,
  imp: ImpRecord | undefined,
  live: LiveCredential | undefined,
): ImpRecord {
  const reference = formatImpTarget(target);

  if (imp === undefined || (live !== undefined && imp.claim?.isHidden === true)) {
    throw buildNotFoundError('imp', reference);
  }

  if (imp.claim !== undefined) {
    throw new ImpClaimError(imp.claim.refusal);
  }

  if (live !== undefined) {
    target.checkHeld?.(live, imp);
  }

  requireImpChange(live, {
    current: toImpAttributes(imp),
    becomes: null,
    reference,
    scope: 'manage',
    forksOrMoves: true,
  });

  return imp;
}

// the target of a turn on the source, which the caller must be able to copy
export function toCopyTarget(target: Readonly<ImpTarget>): ImpTarget {
  return {
    ...target,
    checkHeld: (live, imp) => {
      requireCopySource(target, imp, live);
    },
  };
}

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

export function buildSourceChangedError(target: Readonly<ImpTarget>) {
  const source = formatImpTarget(target);

  return buildConflictError(
    'imp',
    source,
    `imp ${source} changed during the fork; the fork was not made`,
  );
}
