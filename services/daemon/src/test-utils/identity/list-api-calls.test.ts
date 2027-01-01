import { expect, test } from 'bun:test';
import { buildMockNewApiCall } from '../platform/build-mock-new-api-call';
import { createTestDatabase } from '../platform/create-test-database';
import { listApiCalls } from './list-api-calls';
import { writeApiCall } from './write-api-call';

test('it lists the calls that named one imp', async () => {
  const ctx = await createTestDatabase();

  await writeApiCall(ctx.db, buildMockNewApiCall({ procedure: 'imps.stop', impName: 'dev' }));
  await writeApiCall(ctx.db, buildMockNewApiCall({ procedure: 'imps.start', impName: 'other' }));

  const calls = await listApiCalls(ctx.db, { kind: 'name', project: null, name: 'dev' }, 10, null);

  expect(calls.map((call) => call.procedure)).toStrictEqual(['imps.stop']);
});
