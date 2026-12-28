import { expect, test } from 'bun:test';
import { readOpenOperations, readOperation } from '@impz/durable';
import { createTestDatabase } from './create-test-database';
import { seedNoOperations, seedPrunedOperation } from './seed-no-operations';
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

test('it prunes only the named operation', async () => {
  const database = await createTestDatabase();

  const seed = {
    kind: 'room.tidy',
    params: { room: 'hall' },
    targetId: 'hall',
    nowMs: 1_800_000_000_000,
  };

  const kept = await seedOperation(database.db, { ...seed, state: 'queued' });
  const ended = await seedOperation(database.db, { ...seed, state: 'ended' });

  await seedPrunedOperation(database.db, ended);

  const gone = await readOperation(database.db, ended);
  const current = await readOperation(database.db, kept);

  expect(gone).toBeNull();
  expect(current?.state).toBe('queued');
});
