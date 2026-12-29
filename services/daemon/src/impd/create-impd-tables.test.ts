import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { createImpdTables } from './create-impd-tables';
import folders from './generated-parts/folders.json' with { type: 'json' };

async function setupTest() {
  const database = await createTestDatabase();

  const counters = {
    withImp: () => {
      throw new Error('Unexpected turn.');
    },
    requireRunningImp: () => {
      throw new Error('Unexpected start.');
    },
    countTurnQueue: () => 0,
    tracker: { count: () => 0 },
  };

  return { ...database, counters };
}

test('it opens with the upgrade receipts beside the legacy tables', async () => {
  const ctx = await setupTest();

  ctx.db.sqlite.run('CREATE TABLE upgrade_markers (digest text PRIMARY KEY, marker text NOT NULL)');

  const core = await createImpdTables(ctx.db, ctx.counters, null);

  expect(core.earlyParts.map((part) => part.name).toSorted()).toStrictEqual(
    Object.keys(folders)
      .filter((name) => name !== 'ssh')
      .toSorted(),
  );
});

test('it registers HTTPS even when the domain is off', async () => {
  const ctx = await setupTest();
  const core = await createImpdTables(ctx.db, ctx.counters, null);

  expect(core.earlyParts.map((part) => part.name)).toContain('https');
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

  await expect(ctx.restartImpd()).rejects.toThrow('No owner for unclaimed_rows');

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

test('it registers access as the owner of the token, SSH key and call audit tables', async () => {
  const ctx = await setupTest();
  const assembly = await createImpdTables(ctx.db, ctx.counters, null);

  expect(assembly.earlyParts.map((part) => part.name)).toContain('access');
});

test('it leaves SSH out of the parts assembled before guest and access services exist', async () => {
  const ctx = await setupTest();
  const assembly = await createImpdTables(ctx.db, ctx.counters, null);

  expect(assembly.earlyParts.map((part) => part.name)).not.toContain('ssh');
});

test('it rejects an unowned table whose name resembles migration bookkeeping', async () => {
  const ctx = await setupTest();

  ctx.db.sqlite.run('CREATE TABLE kysely_migration_extra (id text PRIMARY KEY)');

  await expect(createImpdTables(ctx.db, ctx.counters, null)).rejects.toThrow(
    'No owner for kysely_migration_extra',
  );
});
