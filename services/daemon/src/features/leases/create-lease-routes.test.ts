import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  return {
    client: harness.client,
    seedDeps: { db: harness.impd.db, impd: harness.impd, createTestImage: harness.createTestImage },
  };
}

test('#leases.acquire reaches an imp in a project by its project and name', async () => {
  const ctx = await setupTest();

  const seeded = await seedProjectImp(ctx.seedDeps, {
    name: 'pr-142',
    project: 'shop',
    isRunning: true,
  });

  const acquired = await ctx.client.leases.acquire({
    name: 'shop/pr-142',
    label: 'build',
    ttlSeconds: 60,
  });

  const held = await ctx.client.leases.list({ name: seeded.id });

  expect(acquired).toStrictEqual({
    name: 'pr-142',
    owner: { principal: expect.any(String), display: expect.any(String), label: 'build' },
    until: expect.any(Date),
  });

  expect(held).toStrictEqual([acquired]);
});
