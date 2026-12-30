import { readOperation } from '@impz/durable';
import * as z from 'zod';
import type { ImpDatabase } from '../../platform/db/open-database';

export const MOVE_RECEIVE_KIND = 'move-receive';
export const MoveReceiveParamsSchema = z.object({ ticketId: z.string() });

export type MoveReceiveParams = z.infer<typeof MoveReceiveParamsSchema>;

// what the steps so far learned; each step that returns a result returns all of it
const ProgressSchema = z.object({
  claimedAtMs: z.int().default(0),
  artifactIds: z.array(z.string()).default([]),
  annotations: z.record(z.string(), z.string()).default({}),
  outcome: z.enum(['moved', 'aborted']).nullable().default(null),
});

export type MoveReceiveProgress = z.infer<typeof ProgressSchema>;

export async function readMoveReceiveProgress(
  db: ImpDatabase,
  operationId: string,
): Promise<MoveReceiveProgress> {
  const operation = await readOperation(db, operationId);

  return ProgressSchema.parse(operation?.result ?? {});
}

// The accept step records its undo before its first call, so a record means that a call may have
// reached the sender, and no undo may drop the copy.
export async function readMayHaveAccepted(db: ImpDatabase, operationId: string): Promise<boolean> {
  const operation = await readOperation(db, operationId);

  return operation?.steps.find((step) => step.name === 'accept')?.hasUndoRecord ?? false;
}
