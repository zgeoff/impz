import { Database, constants } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { REGISTERED_MIGRATIONS } from '../../impd/registered-migrations';
import { runMigrations } from '../../platform/db/run-migrations';
import { createUnmigratedDatabase } from './create-unmigrated-database';
import { seedFutureMigration } from './seed-future-migration';
import { seedHotMigrationJournal } from './seed-hot-migration-journal';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'imp-hot-journal-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const path = join(directory, 'imp.sqlite');
  const db = createUnmigratedDatabase(path);

  return { path, db };
}

test.each([
  {
    change: 'insert' as const,
    prepare: () => Promise.resolve(),
    before: { name: '999_from_a_newer_impd' },
    after: null,
  },
  {
    change: 'delete' as const,
    prepare: seedFutureMigration,
    before: null,
    after: { name: '999_from_a_newer_impd' },
  },
])('it leaves an uncommitted $change on disk for SQLite to roll back', async (fixture) => {
  const ctx = await setupTest();

  await runMigrations(ctx.db, REGISTERED_MIGRATIONS);

  await fixture.prepare(ctx.db);
  await ctx.db.destroy();

  seedHotMigrationJournal(ctx.path, fixture.change);

  const url = pathToFileURL(ctx.path);

  const query =
    "SELECT name FROM kysely_migration NOT INDEXED WHERE name = '999_from_a_newer_impd'";

  url.searchParams.set('immutable', '1');

  using raw = new Database(url.href, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);

  expect(raw.query(query).get()).toStrictEqual(fixture.before);

  using recovered = new Database(ctx.path, { create: false });

  expect(recovered.query(query).get()).toStrictEqual(fixture.after);
});
