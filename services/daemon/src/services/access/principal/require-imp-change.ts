import type { ImpAttributes, Scope } from '@impz/api';
import type { LiveCredential } from '../../../platform/db/types';
import { buildNotFoundError } from '../../../platform/errors/build-not-found-error';
import { decide } from './decide';
import { requireAllowed } from './require-allowed';

interface ImpChangeCheck {
  readonly current: ImpAttributes;
  readonly becomes: ImpAttributes | null;
  readonly reference: string;
  readonly scope: Scope;
  readonly forksOrMoves?: true;
}

export function requireImpChange(live: LiveCredential | undefined, check: ImpChangeCheck): void {
  if (live === undefined) {
    return;
  }

  const sight = decide({
    principal: live.principal,
    scope: 'read',
    target: { on: 'imps', imps: [check.current], becomes: null },
    now: live.nowMs,
  });

  if (!sight.allowed && sight.reason === 'imp_out_of_scope') {
    throw buildNotFoundError('imp', check.reference);
  }

  requireAllowed(live, check.scope, {
    on: 'imps',
    imps: [check.current],
    becomes: check.becomes,
    ...(check.forksOrMoves === true && { forksOrMoves: true }),
  });
}
