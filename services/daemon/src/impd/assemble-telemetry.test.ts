import { expect, mock, test } from 'bun:test';
import { createOpenTables } from '../core/tables/create-open-tables';
import { createTransactions } from '../core/tables/create-transactions';
import { openTableCatalog } from '../core/tables/open-table-catalog';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { assembleTelemetry } from './assemble-telemetry';

async function setupTest() {
  const database = await createTestDatabase();

  const catalog = await openTableCatalog(
    database.db,
    { event_positions: { id: 'id', position: 'position' } },
    [],
  );

  const transactions = createTransactions(database.db);
  const followLog = mock(database.db.log.subscribe);
  const followSamples = mock(() => () => {});

  return {
    followLog,
    followSamples,
    core: {
      transactions,
      db: { log: { ...database.db.log, subscribe: followLog } },
      openTables: createOpenTables(catalog, transactions),
      transact: transactions.transact,
      flushSpans: () => Promise.resolve(),
      imps: { listImps: () => Promise.resolve([]) },
      telemetry: {
        readRam: () => Promise.resolve({ usedMib: 0, budgetMib: 4096 }),
        readDiskUse: () => Promise.resolve({ imps: null }),
        subscribeResources: followSamples,
      },
    },
  };
}

test('it follows nothing when two parts give one metric', async () => {
  const ctx = await setupTest();

  const pond = {
    name: 'pond',
    listGauges: () => [{ metric: 'imp.ducks', value: 7, labels: {} }],
  };

  const telemetry = assembleTelemetry(ctx.core, () => [pond, { ...pond, name: 'orchard' }]);

  await expect(telemetry.open()).rejects.toThrow('orchard gives the metric imp.ducks');

  expect(ctx.followLog).not.toHaveBeenCalled();
  expect(ctx.followSamples).not.toHaveBeenCalled();
});

test('it follows nothing when it can’t store where the export starts', async () => {
  const ctx = await setupTest();

  const telemetry = assembleTelemetry(
    { ...ctx.core, transact: () => Promise.reject(new Error('the disk is full')) },
    () => [],
  );

  await expect(telemetry.open()).rejects.toThrow('the disk is full');

  expect(ctx.followLog).not.toHaveBeenCalled();
  expect(ctx.followSamples).not.toHaveBeenCalled();
});
