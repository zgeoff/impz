import { expect, mock, test } from 'bun:test';
import { createOpenTables } from '../core/tables/create-open-tables';
import { createTransactions } from '../core/tables/create-transactions';
import { openTableCatalog } from '../core/tables/open-table-catalog';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { assembleTelemetry } from './assemble-telemetry';

test('it follows no log when two parts give one metric', async () => {
  const database = await createTestDatabase();

  const catalog = await openTableCatalog(
    database.db,
    { event_positions: { id: 'id', position: 'position' } },
    [],
  );

  const transactions = createTransactions(database.db);
  const subscribe = mock(database.db.log.subscribe);

  const pond = {
    name: 'pond',
    listGauges: () => [{ metric: 'imp.ducks', value: 7, labels: {} }],
  };

  const telemetry = assembleTelemetry(
    {
      transactions,
      db: { log: { ...database.db.log, subscribe } },
      openTables: createOpenTables(catalog, transactions),
      transact: transactions.transact,
      flushSpans: () => Promise.resolve(),
      imps: { listImps: () => Promise.resolve([]) },
      telemetry: {
        readRam: () => Promise.resolve({ usedMib: 0, budgetMib: 4096 }),
        readDiskUse: () => Promise.resolve({ imps: null }),
        subscribeResources: () => () => {},
      },
    },
    () => [pond, { ...pond, name: 'orchard' }],
  );

  await expect(telemetry.open()).rejects.toThrow('orchard gives the metric imp.ducks');

  expect(subscribe).not.toHaveBeenCalled();
});
