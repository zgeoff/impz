import type { Scope } from '@impz/api';
import invariant from 'tiny-invariant';
import type { Principal } from '../platform/caller/types';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { buildNotFoundError } from '../platform/errors/build-not-found-error';
import { requireImpChange } from '../services/access/principal/require-imp-change';
import type { ResolvedImps } from '../services/access/types';

// The imp the access check resolved for a field. A caller whose grants reach every imp passes the
// check with a reference to no imp, which fails here as the same NOT_FOUND.
export function requireResolvedImp(
  resolved: ResolvedImps,
  field: string,
  reference: string,
): ImpRecord {
  const imp = resolved[field];

  if (imp === undefined) {
    throw buildNotFoundError('imp', reference);
  }

  return imp;
}

// The imp a call's field resolved to, as the target a service acts on by its ID.
export function requireResolvedTarget(
  resolved: ResolvedImps,
  field: string,
  reference: string,
): ImpTarget {
  return { kind: 'resolved', imp: requireResolvedImp(resolved, field, reference) };
}

export interface WriteCaller {
  readonly imps: ResolvedImps;
  readonly principal: Principal;
  readonly scope: Scope | null;
}

export function requireWriteTarget(call: WriteCaller, field: string, reference: string): ImpTarget {
  const imp = requireResolvedImp(call.imps, field, reference);
  const scope = call.scope;

  invariant(scope !== null, 'A call that writes needs an access rule.');

  return {
    kind: 'resolved',
    imp,
    caller: call.principal,
    checkHeld: (live, current) => {
      requireImpChange(live, {
        current: toImpAttributes(current),
        becomes: null,
        reference,
        scope,
      });
    },
  };
}
