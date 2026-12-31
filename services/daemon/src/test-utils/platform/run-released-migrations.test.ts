import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from './create-unmigrated-database';
import { runReleasedMigrations } from './run-released-migrations';
import { runSql } from './run-sql';

test('it leaves the newest migration of the release, and the journal of stored work', async () => {
  const db = createUnmigratedDatabase();

  await runReleasedMigrations(db);

  const newest = await runSql(db, 'SELECT max(name) AS name FROM kysely_migration');
  const work = await runSql(db, 'SELECT id FROM operations');

  expect({ newest, work }).toStrictEqual({ newest: [{ name: '081_retain_handovers' }], work: [] });
});
