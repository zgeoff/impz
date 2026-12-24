import { expect, test } from 'bun:test';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { buildFinalOperation } from '../test-utils/build-final-operation';
import { createTestDurableDatabase } from '../test-utils/create-test-durable-database';
import { queueOperation } from './queue-operation';
import { readOperation } from './read-operation';
import { writeAbandonedOperation } from './write-abandoned-operation';

test('it ends an open operation as failed with the error', async () => {
  const database = await createTestDurableDatabase();

  const queued = await database.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      buildFinalOperation({ effects: [], answers: [] }),
      {
        params: { label: 'oak' },
        principal: 'owner',
        targetId: null,
        parentId: null,
        retryKey: null,
        now: 1_800_000_000_000,
      },
      buildTimeSortedIds(),
    ),
  );

  await writeAbandonedOperation(database.db, {
    id: queued.operationId,
    error: { code: 'gone', message: 'the shelf is gone' },
    now: 1_800_000_000_001,
  });

  const operation = await readOperation(database.db, queued.operationId);

  expect([operation?.state, operation?.error]).toStrictEqual([
    'failed',
    { code: 'gone', message: 'the shelf is gone' },
  ]);
});
