import { defineOperation, queueOperation } from '@impz/durable';
import type { JsonValue } from '@impz/durable';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

interface OperationSeed {
  readonly kind: string;
  readonly params: JsonValue;
  readonly targetId: string | null;

  // queued: not started; undoing: running, with its ending set; ended: failed at endedAtMs
  readonly state: 'queued' | 'undoing' | 'ended';
  readonly nowMs: number;
}

// Puts an operation in the table in a state that a run of one passes through, without running it.
export async function seedOperation(
  db: ImpDatabase,
  seed: Readonly<OperationSeed>,
): Promise<string> {
  const definition = defineOperation<JsonValue, ImpTransaction>({
    kind: seed.kind,
    parseParams: () => structuredClone(seed.params),
    steps: { run: { onRestart: 'fail', run: () => Promise.resolve(undefined) } },
  });

  const queued = await db.transaction().execute((trx) =>
    queueOperation(trx, definition, {
      params: seed.params,
      now: seed.nowMs,
      principal: 'impd',
      targetId: seed.targetId,
      parentId: null,
      retryKey: null,
    }),
  );

  if (seed.state === 'undoing') {
    await db
      .updateTable('operations')
      .set({ state: 'running', ending: 'failed' })
      .where('id', '=', queued.operationId)
      .execute();
  }

  if (seed.state === 'ended') {
    await db
      .updateTable('operations')
      .set({ state: 'failed', ended_at: seed.nowMs })
      .where('id', '=', queued.operationId)
      .execute();
  }

  return queued.operationId;
}
