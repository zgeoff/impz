import { roundToBlocks } from './round-to-blocks';

// Why the disk a header declares is not the disk the set carries, or null when they agree: the
// header's size equals the disk part's length, and its size rounded up to MiB, as the imp's
// creation rounds it, fits the ticket's disk length rounded up the same way.
export function pickDiskRefusal(
  declaredBytes: number,
  logicalBytes: number,
  ticketDiskBytes: number,
): string | null {
  if (declaredBytes !== logicalBytes) {
    return `the header declares a disk of ${String(declaredBytes)} bytes, and the set's disk is ${String(logicalBytes)}`;
  }

  const roundedBytes = roundToBlocks(declaredBytes);
  const allowedBytes = roundToBlocks(ticketDiskBytes);

  if (roundedBytes > allowedBytes) {
    return `the disk takes ${String(roundedBytes)} bytes, over the ${String(allowedBytes)} that the ticket allows`;
  }

  return null;
}
