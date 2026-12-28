import { readOpenOperations } from '@impz/durable';
import type { DurableQueries } from '@impz/durable';
import * as z from 'zod';
import { BootChildSchema } from './boot-params';

const HeldParamsSchema = z.object({ vmId: z.string() });

// The VM IDs that an open operation holds in its params. An operation that is undoing is open, so a
// group that an undo still owns stays out of every sweep.
export async function readHeldVmIds(db: DurableQueries): Promise<ReadonlySet<string>> {
  const open = await readOpenOperations(db);

  const ids = new Set<string>();

  for (const operation of open) {
    for (const step of operation.steps) {
      const child = BootChildSchema.safeParse(step.undoRecord);

      if (
        child.success &&
        step.undoneAt === null &&
        (operation.ending !== null || step.state !== 'succeeded')
      ) {
        ids.add(child.data.record.vmId);
      }
    }

    const held = HeldParamsSchema.safeParse(operation.params);

    if (held.success) {
      ids.add(held.data.vmId);
    }
  }

  return ids;
}
