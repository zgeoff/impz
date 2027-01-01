import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { TABLE_OWNERS } from './generated-parts/part-columns';
import { openImpdTables } from './open-impd-tables';

async function setupTest() {
  const database = await createTestDatabase();

  const openTables = () =>
    openImpdTables(database.db, {
      activity: { isBusy: () => false, uses: () => ({}) },
      reservedLabel: null,
    });

  return { ...database, openTables };
}

test('it opens with the upgrade receipts beside the legacy tables', async () => {
  const ctx = await setupTest();

  ctx.db.sqlite.run('CREATE TABLE upgrade_markers (digest text PRIMARY KEY, marker text NOT NULL)');

  const tables = await ctx.openTables();

  expect(tables.requireDeclaredTables).not.toThrow();
});

test('it refuses a daemon restart with an unowned table', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const steps: string[] = [];

  const ctx = await startTestImpd(stack, {
    boundaries: {
      onStartupStep: (step) => {
        steps.push(step);
      },
    },
  });

  steps.length = 0;

  await ctx.db.schema
    .createTable('unclaimed_rows')
    .addColumn('id', 'text', (column) => column.primaryKey())
    .execute();

  await expect(ctx.restartImpd()).rejects.toThrowWithMessage(
    Error,
    /^the database has tables that this impd does not know: unclaimed_rows\./v,
  );

  expect(steps).toStrictEqual(['build', 'check-list']);
});

test.each([
  { column: null, error: 'Unknown table: image_file_metadata' },
  { column: 'arch', error: 'Invalid columns: image_file_metadata' },
])('it refuses a daemon restart with invalid image metadata ($error)', async (row) => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack);

  const table = ctx.db.schema;

  await (row.column === null
    ? table.dropTable('image_file_metadata').execute()
    : table.alterTable('image_file_metadata').dropColumn(row.column).execute());

  await expect(ctx.restartImpd()).rejects.toThrow(row.error);
});

test('it declares access as the owner of the token, SSH key and call audit tables', () => {
  expect(
    Object.entries(TABLE_OWNERS)
      .filter(([, owner]) => owner.feature === 'access')
      .map(([name]) => name)
      .toSorted(),
  ).toStrictEqual(['api_audit', 'token_ssh_keys', 'tokens']);
});

test.each([
  { table: 'saved_services', column: 'run' },
  { table: 'unsettled_addresses', column: 'may_have_sent' },
])('it refuses a restart when guest services lacks $table.$column', async (row) => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack);

  await ctx.db.schema.alterTable(row.table).dropColumn(row.column).execute();

  await expect(ctx.restartImpd()).rejects.toThrow(`Invalid columns: ${row.table}`);
});

test('it rejects an unowned table whose name resembles migration bookkeeping', async () => {
  const ctx = await setupTest();

  ctx.db.sqlite.run('CREATE TABLE kysely_migration_extra (id text PRIMARY KEY)');

  const tables = await ctx.openTables();

  expect(tables.requireDeclaredTables).toThrowWithMessage(
    Error,
    /^the database has tables that this impd does not know: kysely_migration_extra\./v,
  );
});
