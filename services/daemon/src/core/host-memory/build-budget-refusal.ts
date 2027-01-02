import type { ImpAttributes } from '@impz/api';
import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import { buildNeededMib } from './build-needed-mib';
import type { PriorityRam } from './types';

export interface ProtectedImp {
  readonly name: string;
  readonly ramMib: number;
  readonly leased: boolean;
  readonly busy: boolean;

  // what decide() reads to say who may see this imp
  readonly attributes: ImpAttributes;
}

export interface RamShortfall {
  readonly budgetMib: number;
  readonly usedMib: number;
  readonly requestedMib: number;
  readonly protected: readonly ProtectedImp[];

  // the priority imps' RAM that they leave unused, which the refused imp may not take
  readonly kept?: PriorityRam;
}

// the whole budget, the part of it outside the host's huge page pool, or the pool
export type RamBudgetName = 'ram' | 'ordinary' | 'pool';

interface BudgetDetails {
  readonly budget: RamBudgetName;
  readonly protectedImps: readonly ProtectedImp[];
}

const details = new WeakMap<Refused, BudgetDetails>();

// The refusal only counts the imps that the host may not put to sleep, so a path that forgets to ask
// who may see them names none.
export function buildBudgetRefusal(
  message: string,
  shortfall: Readonly<RamShortfall>,
  budget: RamBudgetName,
): Refused {
  const refused = buildRefused('RAM_BUDGET_EXCEEDED', message, {
    budgetMib: shortfall.budgetMib,
    usedMib: shortfall.usedMib,
    requestedMib: shortfall.requestedMib,
    neededMib: buildNeededMib(
      shortfall.usedMib + (shortfall.kept?.mib ?? 0),
      shortfall.requestedMib,
      shortfall.budgetMib,
    ),
    protected: [],
    protectedHidden: shortfall.protected.length,
  });

  details.set(refused, { budget, protectedImps: shortfall.protected });

  return refused;
}

// the budget that this very refusal is about, and the imps that only some callers may see
export function findBudgetDetails(refused: Refused): BudgetDetails | undefined {
  return details.get(refused);
}
