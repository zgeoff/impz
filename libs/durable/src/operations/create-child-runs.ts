import { toSettledResult } from '@zgeoff/std';
import type { DurableTransaction } from '../durable-tables';
import type { ActiveRuns } from './create-active-runs';
import { readOperation } from './read-operation';
import type { Operation } from './read-operation';

interface ChildRunDeps<TTrx extends DurableTransaction> {
  readonly withTransaction: <T>(work: (trx: TTrx) => Promise<T>) => Promise<T>;
  readonly runs: ActiveRuns;
  readonly park: (operation: Operation, why: string) => void;
}

export function createChildRuns<TTrx extends DurableTransaction>(deps: ChildRunDeps<TTrx>) {
  const readReady = async (id: string): Promise<Operation | null> => {
    for (;;) {
      const snapshot = await deps.withTransaction(async (trx) => {
        const child = await trx
          .selectFrom('operations')
          .select('id')
          .where('parent_id', '=', id)
          .where('state', 'in', ['queued', 'running'])
          .executeTakeFirst();

        const pending = child === undefined ? undefined : deps.runs.findRun(child.id);

        return {
          child,
          pending,
          operation: pending === undefined ? await readOperation(trx, id) : null,
        };
      });

      if (snapshot.pending !== undefined) {
        await toSettledResult(snapshot.pending);

        continue;
      }

      const operation = snapshot.operation;

      if (operation === null || (operation.state !== 'queued' && operation.state !== 'running')) {
        return null;
      }

      if (snapshot.child === undefined) {
        return operation;
      }

      deps.park(operation, `waiting for child operation ${snapshot.child.id}`);

      return null;
    }
  };

  return { readReady };
}
