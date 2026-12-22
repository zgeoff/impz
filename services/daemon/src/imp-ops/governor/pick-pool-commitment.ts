export interface PoolReading {
  readonly baseMib: number;
  readonly pluggedMib: number;
  readonly requestedMib: number;

  // the pool pages the host counts for the guest, all of them under its cap; null where the cap does
  // not reach the running VM and every page it holds, or where the pages cannot be counted
  readonly heldMib: number | null;
}

// The pool MiB to promise a running elastic guest after a reading of it, where null is a guest with
// no promise, which counts its whole charge. The figure falls only for a VM under its cap, once an
// unplug has settled and the guest's pages fit the smaller size.
export function pickPoolCommitment(currentMib: number | null, reading: PoolReading): number | null {
  const seenMib = reading.baseMib + Math.max(reading.pluggedMib, reading.requestedMib);

  if (currentMib === null) {
    return reading.heldMib === null ? null : Math.max(seenMib, reading.heldMib);
  }

  if (reading.pluggedMib !== reading.requestedMib) {
    return Math.max(currentMib, seenMib);
  }

  if (seenMib < currentMib && (reading.heldMib === null || reading.heldMib > seenMib)) {
    return currentMib;
  }

  return seenMib;
}
