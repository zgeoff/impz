import { MoveFormatSchema } from '@impz/api';
import { readOperation } from '@impz/durable';
import * as z from 'zod';
import type { ImpDatabase } from '../../platform/db/open-database';
import { EarlyHistorySchema } from './early-history-schema';
import { SetWarmPlanSchema } from './read-set-warm-plan';
import { SealedHistorySchema } from './sealed-history-schema';

// what the steps of a start so far learned; each step that returns a result returns all of it
const ProgressSchema = z.object({
  bytes: z.int().nonnegative().optional(),
  diskBytes: z.int().positive().optional(),
  ticketId: z.string().optional(),
  secretSha256: z.string().optional(),
  firstReadByMs: z.int().optional(),
  artifactId: z.string().optional(),

  // the memory of a sleeping imp that the set carries, which the mark found
  warm: SetWarmPlanSchema.optional(),

  // whether the receiver asked for the system drive, and the artifact that holds it
  needsSystemDrive: z.boolean().optional(),
  driveArtifactId: z.string().optional(),

  // what a `zfs send` of the stopped disk takes by its estimate, on a host that sends streams, and
  // the form of the disk the receiver picked, with the bound it approved for a stream
  streamEstimateBytes: z.int().nonnegative().optional(),
  format: MoveFormatSchema.optional(),
  streamBytes: z.int().positive().optional(),

  // what the mark wrote before the imp stopped, which is missing when the checkpoints changed under
  // its write
  early: EarlyHistorySchema.optional(),

  // whether the imp's checkpoints under the mark are those the early history was written from
  isHistoryCurrent: z.boolean().optional(),

  // the checkpoints that the set carries, as one history artifact of deltas
  history: SealedHistorySchema.optional(),
});

export type SetMoveStartProgress = z.infer<typeof ProgressSchema>;

export async function readSetMoveStartProgress(
  db: ImpDatabase,
  operationId: string,
): Promise<SetMoveStartProgress> {
  const operation = await readOperation(db, operationId);

  return ProgressSchema.parse(operation?.result ?? {});
}
