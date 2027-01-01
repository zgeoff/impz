import { expect, test } from 'bun:test';
import { createTestDatabase } from '../platform/create-test-database';
import { buildMockTokenRecord } from './build-mock-token-record';
import { listTokenRecords } from './list-token-records';
import { writeTokenRecord } from './write-token-record';

test('it writes a token to the database', async () => {
  const ctx = await createTestDatabase();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const tokens = await listTokenRecords(ctx.db);

  expect(tokens).toStrictEqual([token]);
});
