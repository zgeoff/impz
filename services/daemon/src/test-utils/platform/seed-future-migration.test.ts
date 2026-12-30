import { expect, test } from 'bun:test';
import { REGISTERED_MIGRATIONS } from '../../impd/registered-migrations';
import { runMigrations } from '../../platform/db/run-migrations';
import { createUnmigratedDatabase } from './create-unmigrated-database';
import { seedFutureMigration } from './seed-future-migration';

test('it records a migration beyond the daemon’s supported history', async () => {
  const db = createUnmigratedDatabase();

  await runMigrations(db, REGISTERED_MIGRATIONS);
  await seedFutureMigration(db);

  expect(
    db.sqlite.query("SELECT name FROM kysely_migration WHERE name = '999_from_a_newer_impd'").all(),
  ).toStrictEqual([{ name: '999_from_a_newer_impd' }]);
});
