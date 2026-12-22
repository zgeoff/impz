export interface PoolReading {
  readonly baseMib: number;
  readonly pluggedMib: number;
  readonly requestedMib: number;

  // the pool pages the host counts for the guest
  readonly heldMib: number;

  // whether the cap reaches the running VM and every page it holds
  readonly isCapped: boolean;
}

// The pool MiB to promise a running elastic guest after a reading of it, where null is a guest with
// no promise, which counts its whole charge. The figure falls only for a VM under its cap, once an
// unplug has settled and the guest's pages fit the smaller size.
export function pickPoolCommitment(currentMib: number | null, reading: PoolReading): number | null {
  const seenMib = reading.baseMib + Math.max(reading.pluggedMib, reading.requestedMib);

  if (currentMib === null) {
    return reading.isCapped ? Math.max(seenMib, reading.heldMib) : null;
  }

  if (reading.pluggedMib !== reading.requestedMib) {
    return Math.max(currentMib, seenMib);
  }

  if (seenMib < currentMib && (!reading.isCapped || reading.heldMib > seenMib)) {
    return currentMib;
  }

  return seenMib;
}
