import { SystemDriveSchema } from '@impz/api';
import * as z from 'zod';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';

// What a receiver approved at open for the memory of a warm move over a set: the length of each file
// that the move may carry, and the system drive. The fetch and the checks hold the sender to it.
export const MoveTicketWarmSchema = z.object({
  vmstateBytes: z.int().positive(),
  memBytes: z.int().positive(),

  // the drive that the snapshot reopens, and whether this host lacked it at open
  driveSha256: SystemDriveSchema,
  driveBytes: z.int().positive(),
  isDriveNeeded: z.boolean(),
});

export type MoveTicketWarm = z.infer<typeof MoveTicketWarmSchema>;

// The warm record of a ticket, or null for a cold one
export function readTicketWarm(row: Readonly<Pick<MoveTicketRow, 'warm'>>): MoveTicketWarm | null {
  if (row.warm === null) {
    return null;
  }

  return MoveTicketWarmSchema.parse(JSON.parse(row.warm));
}

// the longest that the set's files may declare: the disk, the memory's two files, and the drive
// when the set carries it
export function countTicketLengths(
  diskBytes: number,
  warm: Readonly<MoveTicketWarm> | null,
): number {
  if (warm === null) {
    return diskBytes;
  }

  const drive = warm.isDriveNeeded ? warm.driveBytes : 0;

  return diskBytes + warm.vmstateBytes + warm.memBytes + drive;
}
