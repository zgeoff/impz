interface Use {
  readonly countAs: string;
  readonly end: () => void;
  vmId: string | null;
}

// The open uses of each imp, under the word that each opener counts as. The core never reads the
// word.
export interface UseTracker {
  readonly open: (impId: string, countAs: string) => () => void;
  readonly reserve: (
    impId: string,
    countAs: string,
    onEnd: () => void,
  ) => { readonly bind: (vmId: string | null) => void; readonly end: () => void };
  readonly endVm: (impId: string, vmId: string) => void;
  readonly count: (impId: string, countAs?: string) => number;
}

export function createUseTracker(): UseTracker {
  const uses = new Map<string, Set<Use>>();

  const reserve: UseTracker['reserve'] = (id, countAs, onEnd) => {
    const group = uses.get(id) ?? new Set<Use>();

    const use: Use = {
      countAs,
      vmId: null,
      end: () => {
        if (!group.delete(use)) {
          return;
        }

        if (group.size === 0) {
          uses.delete(id);
        }

        if (use.vmId !== null) {
          onEnd();
        }
      },
    };

    group.add(use);
    uses.set(id, group);

    return {
      bind: (vmId) => {
        use.vmId = vmId;
      },
      end: use.end,
    };
  };

  return {
    reserve,
    open: (id, countAs) => reserve(id, countAs, () => {}).end,
    endVm: (id, vmId) => {
      for (const use of uses.get(id) ?? []) {
        if (use.vmId === vmId) {
          use.end();
        }
      }
    },
    count: (id, countAs) => {
      const group = uses.get(id);

      if (group === undefined || countAs === undefined) {
        return group?.size ?? 0;
      }

      let total = 0;

      for (const use of group) {
        if (countAs === use.countAs) {
          total += 1;
        }
      }

      return total;
    },
  };
}
