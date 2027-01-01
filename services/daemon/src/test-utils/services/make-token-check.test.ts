import { expect, test } from 'bun:test';
import { openStandaloneAccessTables } from '../../impd/open-standalone-access-tables';
import { writeTokenRecord } from '../../services/access/storage/list-token-records';
import { createTestDatabase } from '../platform/create-test-database';
import { buildMockTokenRecord } from './build-mock-token-record';
import { makeTokenCheck } from './make-token-check';

async function setupTest() {
  const database = await createTestDatabase();

  return { storage: await openStandaloneAccessTables(database.db) };
}

test('it lets a caller through while its token has a row', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.storage, token, []);

  const refused = await ctx.storage.transact(makeTokenCheck(ctx.storage, token.id));

  expect(refused).toBeNull();
});

test('it refuses a caller whose token has no row', async () => {
  const ctx = await setupTest();
  const refused = await ctx.storage.transact(makeTokenCheck(ctx.storage, 'gone'));

  expect(refused).toMatchObject({ code: 'UNAUTHORIZED' });
});
