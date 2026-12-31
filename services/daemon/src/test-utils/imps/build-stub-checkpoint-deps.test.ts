import { expect, test } from 'bun:test';
import { createTestDatabase } from '../platform/create-test-database';
import { buildStubCheckpointDeps } from './build-stub-checkpoint-deps';

test('it refuses each call, as no test that takes it calls a checkpoint', async () => {
  const ctx = await createTestDatabase();

  const deps = buildStubCheckpointDeps(ctx.db);

  expect(() => deps.nowMs()).toThrowWithMessage(Error, 'This test calls no checkpoint.');
});
