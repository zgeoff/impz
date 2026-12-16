import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { buildStatementLog } from './build-statement-log';
import { createTestDatabase } from './create-test-database';

test('it records the statements of a transaction from its begin to its commit', async () => {
  const testDatabase = await createTestDatabase();

  await sql`CREATE TABLE probe (id INTEGER)`.execute(testDatabase.db);

  const log = buildStatementLog(testDatabase.db);

  await testDatabase.db.transaction().execute(async (trx) => {
    await sql`SELECT 1`.execute(trx);
    await sql`insert into "probe" (id) values (1)`.execute(trx);
  });

  expect(log.readWriteTransaction('probe')).toStrictEqual([
    'begin',
    'SELECT 1',
    'insert into "probe" (id) values (1)',
    'commit',
  ]);
});
