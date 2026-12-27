import type { MoveHeader } from '../../features/moves/move-header';

// Why the checkpoints a header lists are not the ones the ticket was opened for, or null when they
// agree: the header lists as many as the ticket counts, and none has a disk longer than the
// longest the ticket allows.
export function pickHistoryRefusal(
  checkpoints: MoveHeader['checkpoints'],
  ticket: Readonly<{ checkpoints: number; max_checkpoint_disk_bytes: number }>,
): string | null {
  if (checkpoints.length !== ticket.checkpoints) {
    return `the header lists ${String(checkpoints.length)} checkpoints, and the ticket counts ${String(ticket.checkpoints)}`;
  }

  const longest = Math.max(0, ...checkpoints.map((checkpoint) => checkpoint.diskBytes));

  if (longest > ticket.max_checkpoint_disk_bytes) {
    return `a checkpoint's disk takes ${String(longest)} bytes, over the ${String(ticket.max_checkpoint_disk_bytes)} that the ticket allows`;
  }

  return null;
}
