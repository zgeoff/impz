import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { seedProjectImp } from '../test-utils/platform/seed-project-imp';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  return harness;
}

test('#leases.acquire reaches an imp in a project by its project and name', async () => {
  const ctx = await setupTest();

  const seeded = await seedProjectImp(
    { db: ctx.impd.db, impd: ctx.impd, createTestImage: ctx.createTestImage },
    { name: 'pr-142', project: 'shop', isRunning: true },
  );

  await ctx.client.leases.acquire({ name: 'shop/pr-142', label: 'build', ttlSeconds: 60 });

  const held = await ctx.client.leases.list({ name: seeded.id });

  expect(held.map((lease) => lease.owner.label)).toStrictEqual(['build']);
});
