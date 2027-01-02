import { isRecord } from '@zgeoff/std';
import type { LiveCredential } from '../../api/types';
import { readAddressHolder } from '../../core/errors/build-address-taken-refusal';
import { findBudgetDetails } from '../../core/host-memory/build-budget-refusal';
import type { ProtectedImp } from '../../core/host-memory/build-budget-refusal';
import type { Refused } from '../../core/tables/refused';
import { isImpVisible } from './principal/is-imp-visible';

// The refusal in the words that this caller may read: it names the imp that has an address only to
// a caller who may see that imp, and the imps that keep the host's memory only to a caller who may
// manage them.
export function showRefusal(refused: Refused, viewer: Readonly<LiveCredential>): Refused {
  const budget = findBudgetDetails(refused);

  if (budget !== undefined) {
    return showProtectedImps(refused, budget.protectedImps, viewer);
  }

  const taken = readAddressHolder(refused);

  if (taken === undefined || taken.holder === null) {
    return refused;
  }

  return isImpVisible(viewer.principal, taken.holder, 'read', viewer.nowMs)
    ? { ...refused, message: taken.fullMessage }
    : refused;
}

function showProtectedImps(
  refused: Refused,
  imps: readonly ProtectedImp[],
  viewer: Readonly<LiveCredential>,
): Refused {
  const visible = imps.filter((imp) =>
    isImpVisible(viewer.principal, imp.attributes, 'manage', viewer.nowMs),
  );

  const data = {
    ...(isRecord(refused.data) && refused.data),
    protected: visible.map((imp) => ({
      name: imp.name,
      ramMib: imp.ramMib,
      leased: imp.leased,
      busy: imp.busy,
    })),
    protectedHidden: imps.length - visible.length,
  };

  return { ...refused, data };
}
