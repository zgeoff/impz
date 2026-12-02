import { expect, test } from 'bun:test';
import { readOpenOperations } from '@impz/durable';
import { createTestDatabase } from './create-test-database';
import { seedNoOperations } from './seed-no-operations';
import { seedOperation } from './seed-operation';

test('it removes every operation, and its steps with it', async () => {
  const database = await createTestDatabase();

  await seedOperation(database.db, {
    kind: 'room.tidy',
    params: { room: 'hall' },
    targetId: 'hall',
    state: 'undoing',
    nowMs: 1_800_000_000_000,
  });

  await seedNoOperations(database.db);

  const open = await readOpenOperations(database.db);

  expect(open).toBeEmpty();
});
