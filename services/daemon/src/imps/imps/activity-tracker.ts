const CONNECTION_KINDS = ['exec', 'proxy', 'ssh', 'tunnel'] as const;

export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

interface Use {
  readonly kind: ConnectionKind;
  readonly end: () => void;
  vmId: string | null;
}

export interface ActivityTracker {
  readonly open: (impId: string, kind: ConnectionKind) => () => void;
  readonly reserve: (
    impId: string,
    kind: ConnectionKind,
    onEnd: () => void,
  ) => { readonly bind: (vmId: string | null) => void; readonly end: () => void };
  readonly endVm: (impId: string, vmId: string) => void;
  readonly count: (impId: string, kind?: ConnectionKind) => number;
}

export function buildActivityTracker(): ActivityTracker {
  const uses = new Map<string, Set<Use>>();

  const reserve: ActivityTracker['reserve'] = (id, kind, onEnd) => {
    const group = uses.get(id) ?? new Set<Use>();

    const use: Use = {
      kind,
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
    open: (id, kind) => reserve(id, kind, () => {}).end,
    endVm: (id, vmId) => {
      for (const use of uses.get(id) ?? []) {
        if (use.vmId === vmId) {
          use.end();
        }
      }
    },
    count: (id, kind) => {
      const group = uses.get(id);

      if (group === undefined || kind === undefined) {
        return group?.size ?? 0;
      }

      let total = 0;

      for (const use of group) {
        if (kind === use.kind) {
          total += 1;
        }
      }

      return total;
    },
  };
}
