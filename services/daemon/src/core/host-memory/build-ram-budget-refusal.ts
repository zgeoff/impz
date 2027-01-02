import type { Refused } from '../tables/refused';
import { buildBudgetRefusal } from './build-budget-refusal';
import type { RamBudgetName, RamShortfall } from './build-budget-refusal';
import type { PriorityRam } from './types';

const BUDGET_TITLES = {
  ram: 'the whole RAM budget',
  ordinary: 'the RAM budget outside the huge page pool',
} as const;

export function buildImpOverBudgetRefusal(
  budget: Exclude<RamBudgetName, 'pool'>,
  shortfall: Readonly<Omit<RamShortfall, 'protected'>>,
): Refused {
  return buildBudgetRefusal(
    `the imp's memory, at its max (${String(shortfall.requestedMib)} MiB), is larger than ${BUDGET_TITLES[budget]} (${String(shortfall.budgetMib)} MiB)`,
    { ...shortfall, protected: [] },
    budget,
  );
}

export function buildRamBudgetRefusal(shortfall: Readonly<RamShortfall>): Refused {
  const used = String(shortfall.usedMib);
  const budget = String(shortfall.budgetMib);
  const requested = String(shortfall.requestedMib);
  const kept = formatKept(shortfall.kept);

  return buildBudgetRefusal(
    `not enough RAM: ${used} of ${budget} MiB in use${kept}, ${requested} MiB requested, and no idle imp left to sleep`,
    shortfall,
    'ram',
  );
}

export function buildOrdinaryBudgetRefusal(shortfall: Readonly<RamShortfall>): Refused {
  const used = String(shortfall.usedMib);
  const budget = String(shortfall.budgetMib);
  const requested = String(shortfall.requestedMib);
  const kept = formatKept(shortfall.kept);

  return buildBudgetRefusal(
    `not enough RAM outside the huge page pool: ${used} of ${budget} MiB in use${kept}, ${requested} MiB requested on 4 KiB pages, and no idle imp left to sleep`,
    shortfall,
    'ordinary',
  );
}

interface HugePoolShortfall {
  readonly totalMib: number;

  // the pool pages in use, and those every admitted guest on 2 MiB pages may still take
  readonly committedMib: number;
  readonly requestedMib: number;
  readonly kept?: PriorityRam;
}

export function buildHugePoolRefusal(shortfall: Readonly<HugePoolShortfall>): Refused {
  const committed = String(shortfall.committedMib);
  const total = String(shortfall.totalMib);
  const requested = String(shortfall.requestedMib);
  const kept = formatKept(shortfall.kept);

  return buildBudgetRefusal(
    `not enough 2 MiB pages: ${committed} of the host's ${total} MiB pool in use or promised to awake imps${kept}, ${requested} MiB requested`,
    {
      budgetMib: shortfall.totalMib,
      usedMib: shortfall.committedMib,
      requestedMib: shortfall.requestedMib,
      protected: [],
      ...(shortfall.kept !== undefined && { kept: shortfall.kept }),
    },
    'pool',
  );
}

function formatKept(kept: Readonly<PriorityRam> | undefined): string {
  if (kept === undefined || kept.mib === 0) {
    return '';
  }

  return ` and ${String(kept.mib)} MiB kept for priority imps (${kept.patterns.join(', ')})`;
}
