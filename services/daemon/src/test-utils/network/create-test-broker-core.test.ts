import { expect, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../../core/tables/types';
import { createTestDatabase } from '../platform/create-test-database';
import { seedRunningImp } from '../platform/seed-running-imp';
import { createTestBrokerCore } from './create-test-broker-core';

test('it writes to an imp of the database that it is given', async () => {
  const ctx = await createTestDatabase();
  const imp = await seedRunningImp(ctx, { name: 'dev' });
  const core = await createTestBrokerCore(ctx.db);

  const written = await core.storage.transact((trx) =>
    core.imps.writeImp(trx, { id: toTagged<ImpID>(imp.id), by: 'impd' }, {}),
  );

  expect(written).toMatchObject({ id: imp.id, name: 'dev' });
});
