import { expect, test } from 'bun:test';
import { readOpenOperations, readOperation } from '@impz/durable';
import { createTestDatabase } from './create-test-database';
import { seedOperation } from './seed-operation';

async function setupTest() {
  const database = await createTestDatabase();

  return {
    seed: (state: 'queued' | 'undoing' | 'ended') =>
      seedOperation(database.db, {
        kind: 'room.tidy',
        params: { room: 'hall' },
        targetId: 'hall',
        state,
        nowMs: 1_800_000_000_000,
      }),
    readState: async (id: string) => {
      const operation = await readOperation(database.db, id);

      return operation === null ? null : { state: operation.state, ending: operation.ending };
    },
    readOpenIds: async () => {
      const open = await readOpenOperations(database.db);

      return open.map((operation) => operation.id);
    },
  };
}

test.each([
  ['queued', { state: 'queued', ending: null }, true],
  ['undoing', { state: 'running', ending: 'failed' }, true],
  ['ended', { state: 'failed', ending: 'failed' }, false],
] as const)('it seeds an operation %s', async (state, expected, isOpen) => {
  const ctx = await setupTest();
  const id = await ctx.seed(state);
  const readState = await ctx.readState(id);
  const openIds = await ctx.readOpenIds();

  expect(readState).toStrictEqual(expected);
  expect(openIds.includes(id)).toBe(isOpen);
});
