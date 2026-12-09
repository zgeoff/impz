const MIB = 1024 * 1024;

// Why the disk a header declares is not the disk the set carries, or null when they agree: the
// header's size equals the disk part's length, and its size rounded up to MiB, as the imp's
// creation rounds it, fits the ticket's bytes.
export function pickDiskRefusal(
  declaredBytes: number,
  logicalBytes: number,
  ticketBytes: number,
): string | null {
  if (declaredBytes !== logicalBytes) {
    return `the header declares a disk of ${String(declaredBytes)} bytes, and the set's disk is ${String(logicalBytes)}`;
  }

  const roundedBytes = Math.ceil(declaredBytes / MIB) * MIB;

  if (roundedBytes > ticketBytes) {
    return `the disk takes ${String(roundedBytes)} bytes, over the ${String(ticketBytes)} that the ticket allows`;
  }

  return null;
}
