import { expect, test } from 'bun:test';
import { createTestDatabase } from '../platform/create-test-database';
import { buildMockTokenRecord } from './build-mock-token-record';
import { listTokenRecords } from './list-token-records';
import { writeTokenRecord } from './write-token-record';

test('it lists the tokens of the database by name', async () => {
  const ctx = await createTestDatabase();

  await writeTokenRecord(ctx.db, buildMockTokenRecord({ name: 'runner' }), []);
  await writeTokenRecord(ctx.db, buildMockTokenRecord({ name: 'builder' }), []);

  const tokens = await listTokenRecords(ctx.db);

  expect(tokens.map((token) => token.name)).toStrictEqual(['builder', 'runner']);
});
