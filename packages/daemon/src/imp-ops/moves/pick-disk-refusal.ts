const MIB = 1024 * 1024;

// Why the disk a header declares is not the disk the set carries, or null when they agree: the
// header's size equals the disk part's length, and its size rounded up to MiB, as the imp's
// creation rounds it, fits the disk length that the ticket was opened for.
export function pickDiskRefusal(
  declaredBytes: number,
  logicalBytes: number,
  ticketDiskBytes: number,
): string | null {
  if (declaredBytes !== logicalBytes) {
    return `the header declares a disk of ${String(declaredBytes)} bytes, and the set's disk is ${String(logicalBytes)}`;
  }

  const roundedBytes = Math.ceil(declaredBytes / MIB) * MIB;

  if (roundedBytes > ticketDiskBytes) {
    return `the disk takes ${String(roundedBytes)} bytes, over the ${String(ticketDiskBytes)} that the ticket allows`;
  }

  return null;
}
