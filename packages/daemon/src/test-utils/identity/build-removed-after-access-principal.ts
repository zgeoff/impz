import type { Principal } from '../../platform/principal/types';

// The principal as it is, except that its first read of `grants`, which the access check makes,
// starts `afterAccess` once. The database runs what it started first before any later query, so a
// write that reads the credential's row after that read finds the removal done.
export function buildRemovedAfterAccessPrincipal(
  principal: Readonly<Principal>,
  afterAccess: () => Promise<unknown>,
): Principal {
  const state: { started: Promise<unknown> | null } = { started: null };

  return {
    ...principal,
    get grants() {
      state.started ??= afterAccess();

      return principal.grants;
    },
  };
}
