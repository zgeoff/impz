import { ImpdError } from '../../platform/errors/impd-error';
import { RefusedError } from '../../platform/errors/refused-error';
import { isImpVisible } from '../../platform/principal/is-imp-visible';
import type { Principal } from '../../platform/principal/types';
import { RamBudgetError } from '../../vm/imps-contract/ram-budget-error';
import type { ProtectedImp } from '../../vm/imps-contract/ram-budget-error';
import { toCaller } from './to-caller';

// who reads the error, at the instant it decides what they may see
interface Viewer {
  readonly principal: Readonly<Principal>;
  readonly nowMs: number;
}

export function toCallerError(error: unknown, viewer: Readonly<Viewer> | null): unknown {
  if (error instanceof RefusedError) {
    const caller = viewer === null ? null : toCaller(viewer.principal, viewer.nowMs);
    const shown = error.refused.showTo?.(caller) ?? error.refused;

    return new ImpdError(error.code, {
      message: shown.message,
      data: shown.data,
      cause: error.cause,
    });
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
