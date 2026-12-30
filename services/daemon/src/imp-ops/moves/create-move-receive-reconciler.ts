import { defineReconciler, readOperationsOfKind } from '@impz/durable';
import type { OperationRunner, ReconcilerDefinition } from '@impz/durable';
import {
  MOVE_RECEIVE_KIND,
  MoveReceiveParamsSchema,
} from '../../features/moves/move-receive-progress';
import type { ImpDatabase } from '../../platform/db/open-database';
import { listMoveTickets } from '../../platform/db/read-move-ticket';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

const PICK_UP_INTERVAL_MS = 5000;

// Starts the operation of each set ticket that has none: the ones a restart found, and any whose
// start the moment of minting missed. The setting is not read: a receiver whose setting went off
// finishes the moves it holds.
export function createMoveReceiveReconciler(
  deps: Readonly<{
    db: ImpDatabase;
    begin: (
      runner: Pick<OperationRunner<ImpTransaction>, 'start'>,
      ticketId: string,
    ) => Promise<void>;
  }>,
): ReconcilerDefinition<ImpTransaction> {
  return defineReconciler<ImpTransaction>({
    name: 'move-receive',
    intervalMs: PICK_UP_INTERVAL_MS,
    reconcile: async (ctx) => {
      const started = new Set<string>();

      for (const operation of await readOperationsOfKind(deps.db, MOVE_RECEIVE_KIND)) {
        const params = MoveReceiveParamsSchema.safeParse(operation.params);

        if (params.success) {
          started.add(params.data.ticketId);
        }
      }

      const tickets = await listMoveTickets(deps.db);

      const waiting = tickets.filter((row) => row.kind === 'set' && !started.has(row.id));

      for (const row of waiting) {
        await deps.begin({ start: ctx.startOperation }, row.id);
      }

      return {
        outcome: waiting.length > 0 ? 'changed' : 'unchanged',
        summary: `started ${String(waiting.length)} move-receive operation(s)`,
      };
    },
  });
}
