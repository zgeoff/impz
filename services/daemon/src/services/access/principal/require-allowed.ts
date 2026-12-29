import type { Scope } from '@impz/api';
import type { Target } from '../../../platform/caller/types';
import type { LiveCredential } from '../../../platform/db/types';
import { buildForbiddenError } from '../../../platform/errors/build-not-found-error';
import { decide } from './decide';

// Decides a write again, in its transaction, for the principal as its token's row holds it now, so
// grants that shrank since the access check refuse the write. A call from impd itself names no
// credential and is never decided.
export function requireAllowed(
  live: Readonly<LiveCredential> | undefined,
  scope: Scope,
  target: Target,
): void {
  if (live === undefined) {
    return;
  }

  const decision = decide({
    principal: live.principal,
    scope,
    target,
    now: live.nowMs,
  });

  if (!decision.allowed) {
    throw buildForbiddenError(decision.message, decision.reason, decision.closest);
  }
}
