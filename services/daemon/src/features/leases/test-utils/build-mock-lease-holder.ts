import invariant from 'tiny-invariant';
import { toCaller } from '../../../identity/auth/to-caller';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import type { LeaseHolder } from '../types';

// The holder that a request of the principal with this ID gives.
export function buildMockLeaseHolder(sub: string, display: string): LeaseHolder {
  const principal = buildMockPrincipal({ id: { iss: 'host:test', sub }, display });
  const caller = toCaller(principal, 0);

  invariant(caller.owner);

  return { ...caller.owner, isOwnerOf: caller.isOwnerOf };
}
