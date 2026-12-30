import type { Principal } from '../../platform/caller/types';
import { ImpdError } from '../../platform/errors/impd-error';
import { readAccessCheck } from './read-access-check';
import type { CallAccessReaders, CallAccessRequest, ResolvedImps } from './types';

// Refuses a call the caller's grants do not allow, and returns the imps the call names. An imp that
// no grant of the caller reaches, at any scope, fails as NOT_FOUND, the same as a reference to an
// imp that does not exist.
export async function requireCallAccess(
  call: CallAccessRequest & { readonly principal: Readonly<Principal> },
  deps: CallAccessReaders & { readonly now: () => number },
): Promise<ResolvedImps> {
  const check = await readAccessCheck(call, deps);

  const result = check(call.principal, deps.now());

  if (result instanceof ImpdError) {
    throw result;
  }

  return result;
}
