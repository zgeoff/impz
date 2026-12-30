import { isRecord } from '@zgeoff/std';
import type { Principal } from '../../platform/caller/types';
import { AddressTakenError } from '../../platform/errors/address-taken-error';
import { buildMovingError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { RamBudgetError } from '../../vm/imps-contract/ram-budget-error';
import type { ProtectedImp } from '../../vm/imps-contract/ram-budget-error';
import { isImpVisible } from './principal/is-imp-visible';

interface Viewer {
  readonly principal: Readonly<Principal>;
  readonly nowMs: number;
}

export function toCallerError(error: unknown, viewer: Readonly<Viewer> | null): unknown {
  if (error instanceof AddressTakenError) {
    return viewer !== null &&
      error.holder !== null &&
      isImpVisible(viewer.principal, error.holder, 'read', viewer.nowMs)
      ? new ImpdError(error.code, { message: error.fullMessage, data: error.data })
      : error;
  }

  if (
    error instanceof ImpdError &&
    (error.code === 'ARRIVING' || error.code === 'MOVED') &&
    isRecord(error.data) &&
    typeof error.data['name'] === 'string'
  ) {
    return buildMovingError(error.data['name']);
  }

  if (!(error instanceof RamBudgetError)) {
    return error;
  }

  const data: unknown = error.data;
  const base = typeof data === 'object' && data !== null ? data : {};

  return new ImpdError(error.code, {
    message: error.message,
    data: { ...base, ...buildVisibleProtected(viewer, error.protectedImps) },
    cause: error.cause,
  });
}

function buildVisibleProtected(viewer: Readonly<Viewer> | null, imps: readonly ProtectedImp[]) {
  const visible =
    viewer === null
      ? []
      : imps.filter((imp) =>
          isImpVisible(viewer.principal, imp.attributes, 'manage', viewer.nowMs),
        );

  return {
    protected: visible.map((imp) => ({
      name: imp.name,
      ramMib: imp.ramMib,
      leased: imp.leased,
      busy: imp.busy,
    })),
    protectedHidden: imps.length - visible.length,
  };
}
