interface SnapshotReading {
  // the base memory and the whole hot-plug region
  readonly wholeMib: number;
  readonly baseMib: number;

  // null for a guest that cannot be read
  readonly memory: { readonly pluggedMib: number; readonly requestedMib: number } | null;

  // what the VM has mapped readable of the pool, or null where that is unknown
  readonly mappedMib: number | null;
}

// The most pool memory that a full snapshot of the guest can read: every slot that holds a plugged
// block. It is the whole region while the guest still moves blocks, and wherever the mapped size
// does not cover what the guest reports.
export function pickSnapshotPoolMib(reading: Readonly<SnapshotReading>): number {
  const memory = reading.memory;
  const mappedMib = reading.mappedMib;

  const isKnown =
    memory !== null &&
    mappedMib !== null &&
    memory.pluggedMib === memory.requestedMib &&
    mappedMib >= reading.baseMib + memory.pluggedMib;

  return isKnown ? Math.min(reading.wholeMib, mappedMib) : reading.wholeMib;
}
