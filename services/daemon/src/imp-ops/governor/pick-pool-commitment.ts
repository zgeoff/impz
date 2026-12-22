export interface PoolReading {
  readonly baseMib: number;
  readonly pluggedMib: number;
  readonly requestedMib: number;

  // the pool pages the host counts for the guest
  readonly heldMib: number;
}

// The pool MiB to promise a running elastic guest after a reading of it, where null is a guest that
// impd knows nothing of. It falls only once an unplug has settled and the guest's pages fit the
// smaller size.
export function pickPoolCommitment(currentMib: number | null, reading: PoolReading): number {
  const seenMib = reading.baseMib + Math.max(reading.pluggedMib, reading.requestedMib);

  if (currentMib === null) {
    return Math.max(seenMib, reading.heldMib);
  }

  if (reading.pluggedMib !== reading.requestedMib) {
    return Math.max(currentMib, seenMib);
  }

  if (seenMib < currentMib && reading.heldMib > seenMib) {
    return currentMib;
  }

  return seenMib;
}
