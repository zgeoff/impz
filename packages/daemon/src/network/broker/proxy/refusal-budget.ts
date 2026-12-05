// A refusal costs the guest almost nothing, so without a budget a guest could
// keep impd writing audit rows as fast as it can open connections.
export interface RefusalBudget {
  readonly tryClaim: (key: string) => boolean;

  // drops the key's count, so a retired lease leaves nothing behind
  readonly forget: (key: string) => void;

  readonly hasCount: (key: string) => boolean;
}

export interface RefusalBudgetOptions {
  readonly perSecond: number;
  readonly now: () => number;
}

export function createRefusalBudget(options: Readonly<RefusalBudgetOptions>): RefusalBudget {
  const state = { second: Number.NaN, counts: new Map<string, number>() };

  return {
    forget: (key) => {
      state.counts.delete(key);
    },

    hasCount: (key) => state.counts.has(key),

    tryClaim: (key) => {
      const second = Math.floor(options.now() / 1000);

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
