// impd keeps each address's expiry and sweeps what is due: before
// Linux 6.10, a firewall set does not refresh an element's timeout on a second add.

export interface AddressAnswer {
  readonly address: string;
  readonly ttlS: number;
}

export interface SetLimits {
  readonly minTtlS: number;
  readonly maxTtlS: number;
  readonly maxPerSlot: number;
}

interface SetChange {
  readonly added: readonly string[];
  readonly removed: readonly string[];
}

export interface HeldAnswer {
  readonly names: readonly string[];
  readonly address: string;
  readonly ttlS: number;
}

export interface EgressSets {
  readonly record: (
    slot: number,
    names: readonly string[],
    answers: readonly AddressAnswer[],
    now: number,
  ) => SetChange;
  readonly isAlias: (slot: number, name: string, now: number) => boolean;

  readonly sweep: (now: number) => ReadonlyMap<number, readonly string[]>;

  readonly prune: (slot: number, keep: (name: string) => boolean) => readonly string[];
  readonly clear: (slot: number) => void;

  // Copies what the slot holds. The answer puts it back, and keeps what the slot learned since as far
  // as the set has room.
  readonly copySlot: (slot: number) => () => void;

  readonly listAddresses: (slot: number) => readonly string[];

  readonly listAnswers: (slot: number, now: number) => readonly HeldAnswer[];
}

interface Entry {
  expiresAt: number;
  readonly names: Set<string>;
}

export function createEgressSets(limits: SetLimits): EgressSets {
  const entries = new Map<number, Map<string, Entry>>();
  const aliases = new Map<number, Map<string, number>>();

  const toExpiryMs = (ttlS: number): number =>
    Math.min(Math.max(ttlS, limits.minTtlS), limits.maxTtlS) * 1000;

  return {
    record: (slot, names, answers, now) => {
      const slotEntries = entries.get(slot) ?? new Map<string, Entry>();
      const slotAliases = aliases.get(slot) ?? new Map<string, number>();

      entries.set(slot, slotEntries);
      aliases.set(slot, slotAliases);

      const added: string[] = [];

      const touched = new Set<string>();

      const longest = Math.max(0, ...answers.map((answer) => answer.ttlS));

      for (const alias of names.slice(1)) {
        const until = now + toExpiryMs(longest);

        slotAliases.set(alias, Math.max(slotAliases.get(alias) ?? 0, until));
      }

      for (const answer of answers) {
        const expiresAt = now + toExpiryMs(answer.ttlS);
        const entry = slotEntries.get(answer.address);

        touched.add(answer.address);

        if (entry === undefined) {
          slotEntries.set(answer.address, { expiresAt, names: new Set(names) });
          added.push(answer.address);
        } else {
          entry.expiresAt = Math.max(entry.expiresAt, expiresAt);

          for (const name of names) {
            entry.names.add(name);
          }
        }
      }

      const removed = [...slotEntries]
        .filter(([address]) => !touched.has(address))
        .toSorted(([, left], [, right]) => left.expiresAt - right.expiresAt)
        .slice(0, Math.max(0, slotEntries.size - limits.maxPerSlot))
        .map(([address]) => address);

      for (const address of removed) {
        slotEntries.delete(address);
      }

      return { added, removed };
    },

    isAlias: (slot, name, now) => (aliases.get(slot)?.get(name) ?? 0) > now,

    sweep: (now) => {
      const due = new Map<number, readonly string[]>();

      for (const [slot, slotEntries] of entries) {
        const expired = [...slotEntries]
          .filter(([, entry]) => entry.expiresAt <= now)
          .map(([address]) => address);

        for (const address of expired) {
          slotEntries.delete(address);
        }

        if (expired.length > 0) {
          due.set(slot, expired);
        }
      }

      for (const slotAliases of aliases.values()) {
        for (const [alias, until] of slotAliases) {
          if (until <= now) {
            slotAliases.delete(alias);
          }
        }
      }

      return due;
    },

    prune: (slot, keep) => {
      const slotEntries = entries.get(slot);

      aliases.delete(slot);

      if (slotEntries === undefined) {
        return [];
      }

      const removed = [...slotEntries]
        .filter(([, entry]) => ![...entry.names].some((name) => keep(name)))
        .map(([address]) => address);

      for (const address of removed) {
        slotEntries.delete(address);
      }

      return removed;
    },

    clear: (slot) => {
      entries.delete(slot);
      aliases.delete(slot);
    },

    copySlot: (slot) => {
      const heldEntries = [...(entries.get(slot) ?? [])].map(
        ([address, entry]) => [address, { ...entry, names: new Set(entry.names) }] as const,
      );

      const heldAliases = [...(aliases.get(slot) ?? [])];

      return () => {
        const slotEntries = new Map<string, Entry>(heldEntries);

        for (const [address, entry] of entries.get(slot) ?? []) {
          const held = slotEntries.get(address);

          if (held !== undefined) {
            slotEntries.set(address, {
              expiresAt: Math.max(held.expiresAt, entry.expiresAt),
              names: new Set([...held.names, ...entry.names]),
            });
          } else if (slotEntries.size < limits.maxPerSlot) {
            slotEntries.set(address, entry);
          }
        }

        entries.set(slot, slotEntries);
        aliases.set(slot, new Map([...heldAliases, ...(aliases.get(slot) ?? [])]));
      };
    },

    listAddresses: (slot) => [...(entries.get(slot)?.keys() ?? [])],

    listAnswers: (slot, now) =>
      [...(entries.get(slot) ?? [])]
        .filter(([, entry]) => entry.expiresAt > now)
        .map(([address, entry]) => ({
          names: [...entry.names],
          address,
          ttlS: Math.ceil((entry.expiresAt - now) / 1000),
        })),
  };
}
