import { expect, test } from 'bun:test';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import type { Transaction } from 'kysely';
import type { DurableTables } from '../durable-tables';
import { buildRecordingOperation } from '../test-utils/build-recording-operation';
import type { RecordingParams } from '../test-utils/build-recording-operation';
import { buildRecordingStep } from '../test-utils/build-recording-step';
import { createTestDurableDatabase } from '../test-utils/create-test-durable-database';
import { createChangeSignal } from './create-change-signal';
import { createOperationRunner } from './create-operation-runner';
import type { OperationDefinition } from './define-operation';
import { readOperationsOfKind } from './read-operations-of-kind';

async function setupTest() {
  const database = await createTestDurableDatabase();

  return {
    db: database.db,
    createRunner: (definitions: readonly OperationDefinition<RecordingParams>[]) =>
      createOperationRunner({
        pause: () => Promise.resolve(),
        ids: buildTimeSortedIds(),
        withTransaction: <T>(run: (trx: Transaction<DurableTables>) => Promise<T>) =>
          database.db.transaction().execute(run),
        definitions,
        changes: createChangeSignal(),
        now: () => 1_800_000_000_000,
        log: { warning: () => {} },
      }),
  };
}

test('it lists the operations of a kind in any state, and leaves out other kinds', async () => {
  const ctx = await setupTest();

  const shelf = buildRecordingOperation('shelf.build', [buildRecordingStep({ name: 'cut' })], []);
  const stool = buildRecordingOperation('stool.build', [buildRecordingStep({ name: 'turn' })], []);
  const runner = ctx.createRunner([shelf, stool]);
  const input = { principal: 'owner', targetId: null, parentId: null, retryKey: null };

  const ended = await runner.start(shelf, { ...input, params: { label: 'oak' } });

  await runner.run(ended.operationId);

  const other = await runner.start(stool, { ...input, params: { label: 'pine' } });

  await runner.run(other.operationId);

  const operations = await readOperationsOfKind(ctx.db, 'shelf.build');

  expect(
    operations.map((operation) => [operation.id, operation.state, operation.params]),
  ).toStrictEqual([[ended.operationId, 'succeeded', { label: 'oak' }]]);
});
