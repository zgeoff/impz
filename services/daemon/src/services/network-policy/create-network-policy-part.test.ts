import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';

function setupTest(wrapDatabase: (db: LoggedDatabase) => LoggedDatabase = (db) => db) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack, { wrapDatabase });
}

test('#imps.policy answers NOT_FOUND for an imp that is removed during the read', async () => {
  const gate = buildQueryGate('egress_policies');

  const ctx = await setupTest(gate.wrap);

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'web', image: 'base' });

  gate.arm();

  const reading = ctx.client.imps.policy({ name: 'web' });

  await gate.reached;

  await ctx.client.imps.remove({ name: 'web' });

  gate.release();

  await expect(reading).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('#networks.list names to a caller whose grant covers dev-* only the imps on the network that match, and none of a project imp that shares a name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.client.networks.create({ name: 'lab' });

  await createReadyImp(ctx.client, { name: 'dev-a', image: 'base', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'dev-b', image: 'base', networks: ['lab'] });
  await createReadyImp(ctx.client, { name: 'prod-a', image: 'base', networks: ['lab'] });
  await seedProjectImp(ctx, { name: 'dev-b', project: 'shop', network: 'lab' });
  await seedProjectImp(ctx, { name: 'dev-c', project: 'shop', network: 'lab' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const listed = await ctx.buildClient(made.secret).networks.list();

  expect(listed).toStrictEqual([
    { name: 'lab', imps: ['dev-a', 'dev-b'], createdAt: expect.toBeDate() },
  ]);
});
