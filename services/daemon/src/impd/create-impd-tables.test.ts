import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { createImpdTables } from './create-impd-tables';
import folders from './generated-parts/folders.json' with { type: 'json' };

async function setupTest() {
  const database = await createTestDatabase();

  const counters = { countTurnQueue: () => 0, tracker: { count: () => 0 } };

  return { ...database, counters };
}

test('it opens with the upgrade receipts beside the legacy tables', async () => {
  const ctx = await setupTest();

  ctx.db.sqlite.run('CREATE TABLE upgrade_markers (digest text PRIMARY KEY, marker text NOT NULL)');

  const core = await createImpdTables(ctx.db, ctx.counters, null);

  expect(core.parts.map((part) => part.name).toSorted()).toStrictEqual(
    Object.keys(folders).toSorted(),
  );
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

test('it refuses a second writer while the existing service owns leases', async () => {
  const ctx = await setupTest();
  const core = await createImpdTables(ctx.db, ctx.counters, null);

  const spec = { feature: 'leases', own: {}, perImp: { imp_leases: 'stays' } };

  expect(() => {
    Reflect.apply(core.tableCore.openTables, null, [spec]);
  }).toThrow('Table already owned: imp_leases');
});

test('it rejects an unowned table whose name resembles migration bookkeeping', async () => {
  const ctx = await setupTest();

  ctx.db.sqlite.run('CREATE TABLE kysely_migration_extra (id text PRIMARY KEY)');

  await expect(createImpdTables(ctx.db, ctx.counters, null)).rejects.toThrow(
    'No owner for kysely_migration_extra',
  );
});

test('it checks the existing lease columns without registering a new lease writer', async () => {
  const ctx = await setupTest();

  ctx.db.sqlite.run('ALTER TABLE imp_leases RENAME COLUMN principal TO unrelated');

  await expect(createImpdTables(ctx.db, ctx.counters, null)).rejects.toThrow(
    'Invalid columns: imp_leases',
  );
});
