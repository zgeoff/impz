import type { Principal } from '../../platform/principal/types';

interface RemovedAfterOptions {
  // `grants` is read by the access check; `grantable` only by a handler's grant authority lookup
  readonly onRead?: 'grants' | 'grantable';

  // how many reads of that field pass before the next one starts the removal
  readonly afterReads?: number;
}

// The principal as it is, except that a chosen read of one field starts `afterAccess` once. The
// database runs what it started first before any later query, so a check that reads the
// credential's row after that read finds the removal done, and a check before it does not.
export function buildRemovedAfterAccessPrincipal(
  principal: Readonly<Principal>,
  afterAccess: () => Promise<unknown>,
  options: Readonly<RemovedAfterOptions> = {},
): Principal {
  const trigger = options.onRead ?? 'grants';
  const state: { started: Promise<unknown> | null; reads: number } = { started: null, reads: 0 };

  const isStartingRead = (field: 'grants' | 'grantable'): boolean => {
    if (field !== trigger) {
      return false;
    }

    state.reads += 1;

    return state.reads > (options.afterReads ?? 0);
  };

  return {
    ...principal,
    get grants() {
      if (isStartingRead('grants')) {
        state.started ??= afterAccess();
      }

      return principal.grants;
    },
    get grantable() {
      if (isStartingRead('grantable')) {
        state.started ??= afterAccess();
      }

      return principal.grantable;
    },
  };
}
