import { expect, test } from 'bun:test';
import { listApiCalls } from '../../services/access/storage/list-api-calls';
import { createTestDatabase } from './create-test-database';
import { seedApiAuditHistory } from './seed-api-audit-history';

test('it writes the requested number of audit rows with the oldest row named', async () => {
  const ctx = await createTestDatabase();

  await seedApiAuditHistory(ctx.db, 2);

  const calls = await listApiCalls(ctx.db, null, 10, null);

  expect(calls.map((call) => [call.at, call.imp])).toStrictEqual([
    [new Date(1), 'dev'],
    [new Date(0), 'oldest'],
  ]);
});
