import type { Principal } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { readAccessCheck } from './read-access-check';
import type { CallAccessReaders, CallAccessRequest, ResolvedImps } from './types';

// Refuses a call the caller's grants do not allow, and returns the imps the call names. An imp that
// no grant of the caller reaches, at any scope, is NOT_FOUND, the same as a reference to an imp that
// does not exist.
export async function readCallAccess(
  call: CallAccessRequest & { readonly principal: Readonly<Principal> },
  deps: CallAccessReaders & { readonly now: () => number },
): Promise<ResolvedImps | Refused> {
  const check = await readAccessCheck(call, deps);

  return isRefused(check) ? check : check(call.principal, deps.now());
}
