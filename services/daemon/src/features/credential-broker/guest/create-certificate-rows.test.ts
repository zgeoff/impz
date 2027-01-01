import { expect, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../../../core/tables/types';
import { createTestBrokerCore } from '../../../test-utils/features/create-test-broker-core';
import { listInstalledCertificates } from '../../../test-utils/features/list-installed-certificates';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { updateImpMove } from '../../../test-utils/platform/seed-move-claim';
import { seedRunningImp } from '../../../test-utils/platform/seed-running-imp';
import { createCertificateRows } from './create-certificate-rows';

async function setupTest() {
  const database = await createTestDatabase();
  const core = await createTestBrokerCore(database.db);

  return {
    db: database.db,
    createRows: (certificate: string) => createCertificateRows({ ...core, certificate }),
  };
}

test('it finds no certificate for an imp that never got one', async () => {
  const ctx = await setupTest();
  const imp = await seedRunningImp(ctx, { name: 'dev' });
  const isCurrent = await ctx.createRows('cert-a').probe(imp.id);

  expect(isCurrent).toBeFalse();
});

test('it finds the certificate that it wrote for the imp', async () => {
  const ctx = await setupTest();
  const imp = await seedRunningImp(ctx, { name: 'dev' });

  const rows = ctx.createRows('cert-a');

  await rows.write(imp.id);

  const isCurrent = await rows.probe(imp.id);

  expect(isCurrent).toBeTrue();
});

test('it takes the certificate of an earlier authority for none', async () => {
  const ctx = await setupTest();
  const imp = await seedRunningImp(ctx, { name: 'dev' });

  await ctx.createRows('cert-old').write(imp.id);

  const isCurrent = await ctx.createRows('cert-new').probe(imp.id);

  expect(isCurrent).toBeFalse();
});

test('it keeps one row for the imp, with the last certificate', async () => {
  const ctx = await setupTest();
  const imp = await seedRunningImp(ctx, { name: 'dev' });

  await ctx.createRows('cert-old').write(imp.id);
  await ctx.createRows('cert-new').write(imp.id);

  const installed = await listInstalledCertificates(ctx.db);

  expect(installed).toStrictEqual([{ impID: toTagged<ImpID>(imp.id), certificate: 'cert-new' }]);
});

test('it answers with the refusal of an imp that a move has claimed, and writes no row', async () => {
  const ctx = await setupTest();
  const imp = await seedRunningImp(ctx, { name: 'dev' });

  await updateImpMove(ctx.db, imp.id, 'sending');

  const answer = await ctx.createRows('cert-a').write(imp.id);
  const installed = await listInstalledCertificates(ctx.db);

  expect({ answer, installed }).toStrictEqual({
    answer: {
      kind: 'refused',
      code: 'MOVING',
      message: 'dev is moving between hosts; try again in 30 s',
      data: { retryAfterS: 30 },
    },
    installed: [],
  });
});
