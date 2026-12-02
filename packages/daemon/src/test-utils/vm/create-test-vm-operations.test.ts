import { expect, test } from 'bun:test';
import { defineOperation } from '@impz/durable';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { createTestVmOperations } from './create-test-vm-operations';

function setupTest() {
  const tidy = defineOperation<{ readonly room: string }, ImpTransaction>({
    kind: 'room.tidy',
    parseParams: () => ({ room: 'hall' }),
    steps: { sweep: { onRestart: 'rerun', run: () => Promise.resolve(undefined) } },
  });

  return { tidy, operations: createTestVmOperations() };
}

test('it runs an operation of its runner to its end and reads it back', async () => {
  const ctx = setupTest();
  const runner = ctx.operations.createRunner([ctx.tidy]);

  const queued = await runner.start(ctx.tidy, {
    params: { room: 'hall' },
    principal: 'owner',
    targetId: null,
    parentId: null,
    retryKey: null,
  });

  await runner.run(queued.operationId);

  const operation = await ctx.operations.readOperation(queued.operationId);

  expect(operation?.state).toBe('succeeded');
});
