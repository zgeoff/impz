import { readOpenOperations, readOperation } from '@impz/durable';
import type { OperationRunner, OperationState } from '@impz/durable';
import * as z from 'zod';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

const HolderParamsSchema = z.object({ holder: z.string() });

// A restart recovers every open operation at once, so an artifact or set operation of this move
// can still be writing its hold while the move's own undo runs. The undo waits for each to end,
// and fails while one is still open, so a later run of it can't write a hold after the release.
export async function settleMoveOperations(
  deps: Readonly<{ db: ImpDatabase; findRunner: () => OperationRunner<ImpTransaction> }>,
  holder: string,
  kinds: readonly string[],
  options: Readonly<{ cancels?: true }> = {},
): Promise<void> {
  const runner = deps.findRunner();

  const open = await readOpenOperations(deps.db);

  for (const operation of open) {
    const params = HolderParamsSchema.safeParse(operation.params);

    if (kinds.includes(operation.kind) && params.success && params.data.holder === holder) {
      if (options.cancels === true) {
        await runner.cancel(operation.id);
      }

      await Promise.allSettled([runner.run(operation.id)]);

      const settled = await readOperation(deps.db, operation.id);

      if (settled !== null && isOpen(settled.state)) {
        throw new Error(
          `operation ${operation.id} for ${holder} is still ${settled.state}, so the undo waits for it`,
        );
      }
    }
  }
}

function isOpen(state: OperationState): boolean {
  return state === 'queued' || state === 'running';
}
