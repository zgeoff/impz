import type { Scope } from '@impz/api';
import type { LiveCredential } from '../../../api/types';
import type { Refused } from '../../../core/tables/refused';
import { toAccessRefusal } from '../to-access-refusal';
import type { Target } from '../types';
import { decide } from './decide';

// Decides a write again, in its transaction, for the principal as its token's row holds it now, so
// grants that shrank since the access check refuse the write.
export function checkAllowed(
  live: Readonly<LiveCredential>,
  scope: Scope,
  target: Target,
): Refused | null {
  return toAccessRefusal(decide({ principal: live.principal, scope, target, now: live.nowMs }));
}
