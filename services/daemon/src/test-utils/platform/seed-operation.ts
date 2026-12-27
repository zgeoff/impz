import { createOperationRunner, defineOperation, queueOperation } from '@impz/durable';
import type { JsonValue } from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

interface OperationSeed {
  readonly kind: string;
  readonly params: JsonValue;
  readonly targetId: string | null;

  // queued: not started; undoing: its step failed and its undo keeps failing, so it stays open;
  // ended: its step failed and the operation ended failed at nowMs
  readonly state: 'queued' | 'undoing' | 'ended';
  readonly nowMs: number;
}

// Puts an operation in the table in a state that a run of one passes through. A queued operation
// never starts; the others run to the state through the durable runner.
export async function seedOperation(
  db: ImpDatabase,
  seed: Readonly<OperationSeed>,
): Promise<string> {
  const definition = defineOperation<JsonValue, ImpTransaction>({
    kind: seed.kind,
    parseParams: () => structuredClone(seed.params),
    steps: {
      run: {
        onRestart: 'fail',
        run: async (ctx) => {
          if (seed.state === 'undoing') {
            await ctx.writeUndo({});
          }

          throw new Error('the seeded step fails');
        },
        undo: () => Promise.reject(new Error('the seeded undo fails')),
      },
    },
  });

  const input = {
    params: seed.params,
    principal: 'impd',
    targetId: seed.targetId,
    parentId: null,
    retryKey: null,
  };

  if (seed.state === 'queued') {
    const queued = await db
      .transaction()
      .execute((trx) =>
        queueOperation(trx, definition, { ...input, now: seed.nowMs }, buildTimeSortedIds()),
      );

    return queued.operationId;
  }

  const runner = createOperationRunner<ImpTransaction>({
    pause: () => Promise.resolve(),
    ids: buildTimeSortedIds(),
    withTransaction: (run) => db.transaction().execute(run),
    definitions: [definition],
    changes: db.log.changes,
    now: () => seed.nowMs,
    log: { warning: () => {} },
  });

  const started = await runner.start(definition, input);

  await runner.run(started.operationId);

  return started.operationId;
}
