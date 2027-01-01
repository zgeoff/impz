import { expect, test } from 'bun:test';
import { createTestDatabase } from '../platform/create-test-database';
import { buildMockTokenRecord } from './build-mock-token-record';
import { listTokenRecords } from './list-token-records';
import { removeTokenRecord } from './remove-token-record';
import { writeTokenRecord } from './write-token-record';

test('it removes one token from the database', async () => {
  const ctx = await createTestDatabase();

  const kept = buildMockTokenRecord();
  const removed = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, kept, []);
  await writeTokenRecord(ctx.db, removed, []);
  await removeTokenRecord(ctx.db, removed.id);

  const tokens = await listTokenRecords(ctx.db);

  expect(tokens).toStrictEqual([kept]);
});
