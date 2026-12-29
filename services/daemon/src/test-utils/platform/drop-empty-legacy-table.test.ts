import { expect, test } from 'bun:test';
import { createTestDatabase } from './create-test-database';
import { dropEmptyLegacyTable } from './drop-empty-legacy-table';
import { runSql } from './run-sql';

async function setupTest() {
  const ctx = await createTestDatabase();

  await ctx.db.schema
    .createTable('fixture_catalog')
    .addColumn('item', 'text', (column) => column.primaryKey())
    .execute();

  return ctx;
}

test('it drops an empty legacy table', async () => {
  const ctx = await setupTest();

  await dropEmptyLegacyTable(ctx.db, 'fixture_catalog');

  const tables = await runSql(
    ctx.db,
    "SELECT name FROM sqlite_schema WHERE name = 'fixture_catalog'",
  );

  expect(tables).toStrictEqual([]);
});

test('it refuses to drop a populated legacy table', async () => {
  const ctx = await setupTest();

  await runSql(ctx.db, "INSERT INTO fixture_catalog (item) VALUES ('basket')");

  await expect(dropEmptyLegacyTable(ctx.db, 'fixture_catalog')).rejects.toThrow(
    'Expected fixture_catalog to be empty before dropping it.',
  );

  const rows = await runSql(ctx.db, 'SELECT item FROM fixture_catalog');

  expect(rows).toStrictEqual([{ item: 'basket' }]);
});
