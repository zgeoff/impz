import { expect, test } from 'bun:test';
import { buildMockNewApiCall } from '../platform/build-mock-new-api-call';
import { createTestDatabase } from '../platform/create-test-database';
import { listApiCalls } from './list-api-calls';
import { writeApiCall } from './write-api-call';

test('it writes a call to the audit log of the database', async () => {
  const ctx = await createTestDatabase();

  await writeApiCall(ctx.db, buildMockNewApiCall({ procedure: 'imps.stop' }));

  const calls = await listApiCalls(ctx.db, null, 10, null);

  expect(calls.map((call) => call.procedure)).toStrictEqual(['imps.stop']);
});
