import type { LiveGuard } from '../../platform/db/types';
import { buildMockPrincipal } from '../identity/build-mock-principal';

// A guard that finds the credential live, and records for each call whether the queries it got
// belong to a transaction.
export function buildStubLiveGuard() {
  const inTransaction: boolean[] = [];

  const guard: LiveGuard = (queries) => {
    inTransaction.push(queries?.isTransaction ?? false);

    return Promise.resolve({ principal: buildMockPrincipal(), nowMs: 0 });
  };

  return { guard, inTransaction };
}
