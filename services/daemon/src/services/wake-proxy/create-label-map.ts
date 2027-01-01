import { collectHostLabels } from '@impz/api';
import type { Imp } from '../../core/write-imp/imp';

interface LabelHolder {
  readonly id: string;

  // null: the imp's own port
  readonly service: string | null;
}

// Which imp holds each whole label. An imp that changes during a full pass keeps the change: the
// pass may have read it before.
export function createLabelMap() {
  const imps = new Map<string, { readonly imp: Imp; readonly labels: readonly string[] }>();
  const holders = new Map<string, LabelHolder[]>();
  const passes = new Set<Set<string>>();

  const writeImp = (id: string, imp: Imp | null): void => {
    for (const label of imps.get(id)?.labels ?? []) {
      const others = holders.get(label)?.filter((holder) => holder.id !== id) ?? [];

      if (others.length === 0) {
        holders.delete(label);
      } else {
        holders.set(label, others);
      }
    }

    if (imp === null) {
      imps.delete(id);

      return;
    }

    const labels = collectHostLabels(imp);

    for (const each of labels) {
      holders.set(each.label, [...(holders.get(each.label) ?? []), { id, service: each.service }]);
    }

    imps.set(id, { imp, labels: labels.map((each) => each.label) });
  };

  return {
    followImp: (id: string, imp: Imp | null): void => {
      for (const changed of passes) {
        changed.add(id);
      }

      writeImp(id, imp);
    },
    runPass: async (listImps: () => Promise<readonly Imp[]>): Promise<void> => {
      const changed = new Set<string>();

      passes.add(changed);

      try {
        const listed = new Map<string, Imp>();

        for (const imp of await listImps()) {
          listed.set(imp.id, imp);
        }

        for (const id of new Set([...imps.keys(), ...listed.keys()])) {
          if (!changed.has(id)) {
            writeImp(id, listed.get(id) ?? null);
          }
        }
      } finally {
        passes.delete(changed);
      }
    },

    // null also when two imps hold the label, so neither gets the request
    findHolder: (label: string): LabelHolder | null => {
      const [holder, other] = holders.get(label) ?? [];

      return holder === undefined || other !== undefined ? null : holder;
    },
    listImps: (): readonly Imp[] => [...imps.values()].map((held) => held.imp),
  };
}
