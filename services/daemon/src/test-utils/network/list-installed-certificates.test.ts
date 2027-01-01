import { expect, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import { isRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import { createTestDatabase } from '../platform/create-test-database';
import { seedRunningImp } from '../platform/seed-running-imp';
import { createTestBrokerCore } from './create-test-broker-core';
import { listInstalledCertificates } from './list-installed-certificates';

test('it lists the certificate of an imp that has one', async () => {
  const ctx = await createTestDatabase();
  const imp = await seedRunningImp(ctx, { name: 'dev' });
  const core = await createTestBrokerCore(ctx.db);

  const id = toTagged<ImpID>(imp.id);

  await core.storage.transact(async (trx) => {
    const writable = await core.imps.writeImp(trx, { id, by: 'impd' }, {});

    return isRefused(writable)
      ? writable
      : core.storage.tables.putFor(trx, writable, 'broker_trust', { certificate: 'cert-a' });
  });

  const installed = await listInstalledCertificates(ctx.db);

  expect(installed).toStrictEqual([{ impID: id, certificate: 'cert-a' }]);
});
