import type { HugePagePool } from '../../vm/host/host-resources';

export interface Budgets {
  readonly ramMib: number;

  // null on a host with no huge page pool
  readonly ordinaryMib: number | null;
}

// A guest on 2 MiB pages takes its memory from the pool, so the ordinary budget does not bound it.
export function buildGuestBudgets(budgets: Readonly<Budgets>, hugePagesMib: number): Budgets {
  return hugePagesMib > 0 ? { ...budgets, ordinaryMib: null } : budgets;
}

// The host reserves the pool out of the RAM the budget counts, and a guest on 4 KiB pages never
// gets a pool page, so those guests share only the budget less the whole pool.
export function buildBudgets(budgetMib: number, pool: HugePagePool | null): Budgets {
  return {
    ramMib: budgetMib,
    ordinaryMib:
      pool === null || pool.totalMib === 0 ? null : Math.max(0, budgetMib - pool.totalMib),
  };
}
