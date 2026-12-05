// A refusal costs the guest almost nothing, so without a budget a guest could
// keep impd writing audit rows as fast as it can open connections.
export interface RefusalBudget {
  readonly tryClaim: (key: string) => boolean;

  // drops the count of each key that isKept refuses, so a retired lease leaves nothing behind
  readonly forgetExcept: (isKept: (key: string) => boolean) => void;

  // whether the key has a count for the current second
  readonly hasCount: (key: string) => boolean;
}

export interface RefusalBudgetOptions {
  readonly perSecond: number;
  readonly now: () => number;
}

export function createRefusalBudget(options: Readonly<RefusalBudgetOptions>): RefusalBudget {
  const state = { second: Number.NaN, counts: new Map<string, number>() };

  return {
    forgetExcept: (isKept) => {
      for (const key of state.counts.keys()) {
        if (!isKept(key)) {
          state.counts.delete(key);
        }
      }
    },

    hasCount: (key) => state.second === getSecond(options.now()) && state.counts.has(key),

    tryClaim: (key) => {
      const second = getSecond(options.now());

      if (second !== state.second) {
        state.second = second;

        state.counts.clear();
      }

      const count = state.counts.get(key) ?? 0;

      if (count >= options.perSecond) {
        return false;
      }

      state.counts.set(key, count + 1);

      return true;
    },
  };
}

function getSecond(nowMs: number): number {
  return Math.floor(nowMs / 1000);
}
