import type { Scope } from '@impz/api';
import type { Principal } from '../../platform/caller/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { requireImpChange } from './principal/require-imp-change';

interface WriteRequest {
  readonly principal: Principal;
  readonly scope: Scope;

  // the imp as the caller named it, for the words of a refusal
  readonly reference: string;
}

// The target of a write that takes no `Check` yet. Its service runs `checkHeld` on the caller and
// the imp as they are after the wait.
export function buildWriteTarget(request: WriteRequest, imp: ImpRecord): ImpTarget {
  return {
    kind: 'resolved',
    imp,
    caller: request.principal,
    checkHeld: (live, current) => {
      requireImpChange(live, {
        current: toImpAttributes(current),
        becomes: null,
        reference: request.reference,
        scope: request.scope,
      });
    },
  };
}
