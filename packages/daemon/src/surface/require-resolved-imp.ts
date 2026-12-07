import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import { buildNotFoundError } from '../platform/errors/build-not-found-error';
import type { ResolvedImps } from './require-call-access';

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
