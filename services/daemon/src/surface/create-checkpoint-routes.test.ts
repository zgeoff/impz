import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { seedProjectImp } from '../test-utils/platform/seed-project-imp';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('base');

  await createReadyImp(harness.client, { name: 'dev-a', image: 'base' });

  const checkpoint = await harness.client.checkpoints.create({ name: 'dev-a', label: 'clean' });

  const made = await harness.client.tokens.create({
    name: 'dev',
    scope: 'manage',
    imps: ['dev-*'],
  });

  return {
    client: harness.client,
    advance: harness.advance,
    scoped: harness.buildClient(made.secret),
    checkpoint,
    seedDeps: { db: harness.impd.db, impd: harness.impd, createTestImage: harness.createTestImage },
  };
}

test('#checkpoints.unpin by a scoped caller drops its own pin and leaves the pin of another caller', async () => {
  const ctx = await setupTest();

  await ctx.client.checkpoints.pin({ name: 'dev-a', checkpoint: 'clean' });
  await ctx.scoped.checkpoints.pin({ name: 'dev-a', checkpoint: 'clean' });
  await ctx.scoped.checkpoints.unpin({ name: 'dev-a', checkpoint: 'clean' });

  const whileHeldByRoot = await ctx.client.checkpoints.listDetails({ name: 'dev-a' });

  await ctx.client.checkpoints.unpin({ name: 'dev-a', checkpoint: 'clean' });

  const afterRoot = await ctx.client.checkpoints.listDetails({ name: 'dev-a' });

  expect(whileHeldByRoot.map((detail) => detail.pinned)).toStrictEqual([true]);
  expect(afterRoot.map((detail) => detail.pinned)).toStrictEqual([false]);
});

test('#checkpoints.unpin by a scoped caller unpins a checkpoint that only it pinned', async () => {
  const ctx = await setupTest();

  await ctx.scoped.checkpoints.pin({ name: 'dev-a', checkpoint: 'clean' });
  await ctx.scoped.checkpoints.unpin({ name: 'dev-a', checkpoint: 'clean' });

  const details = await ctx.client.checkpoints.listDetails({ name: 'dev-a' });

  expect(details.map((detail) => detail.pinned)).toStrictEqual([false]);
});

test('#checkpoints.unpin by an unscoped caller drops the pins of every caller', async () => {
  const ctx = await setupTest();

  await ctx.scoped.checkpoints.pin({ name: 'dev-a', checkpoint: 'clean' });
  await ctx.client.checkpoints.pin({ name: 'dev-a', checkpoint: 'clean' });
  await ctx.client.checkpoints.unpin({ name: 'dev-a', checkpoint: 'clean' });

  const details = await ctx.client.checkpoints.listDetails({ name: 'dev-a' });

  expect(details.map((detail) => detail.pinned)).toStrictEqual([false]);
});

test('#checkpoints.listKept answers FORBIDDEN to a token limited to some imps', async () => {
  const ctx = await setupTest();

  await expect(ctx.scoped.checkpoints.listKept()).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('#checkpoints.unpinKept answers FORBIDDEN to a token limited to some imps', async () => {
  const ctx = await setupTest();

  await ctx.client.checkpoints.pin({ name: 'dev-a', checkpoint: 'clean' });

  const unpinning = ctx.scoped.checkpoints.unpinKept({ checkpoint: ctx.checkpoint.id });

  const details = await ctx.client.checkpoints.listDetails({ name: 'dev-a' });

  await expect(unpinning).rejects.toMatchObject({ code: 'FORBIDDEN' });

  expect(details.map((detail) => detail.pinned)).toStrictEqual([true]);
});

test('#checkpoints.listDetails gives the digest of a checkpoint once it is sealed', async () => {
  const ctx = await setupTest();

  // the seal reconciler is due on its timer
  ctx.advance(3_600_000);

  await waitFor(async () => {
    const details = await ctx.client.checkpoints.listDetails({ name: 'dev-a' });

    expect(details).toStrictEqual([
      { ...ctx.checkpoint, pinned: false, digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u) },
    ]);
  });
});

test('#checkpoints.create reaches an imp in a project by its project and name', async () => {
  const ctx = await setupTest();

  const seeded = await seedProjectImp(ctx.seedDeps, {
    name: 'pr-142',
    project: 'shop',
    isRunning: true,
  });

  const made = await ctx.client.checkpoints.create({ name: 'shop/pr-142', label: 'clean' });
  const listed = await ctx.client.checkpoints.list({ name: seeded.id });

  expect(made).toStrictEqual({
    id: expect.any(String),
    label: 'clean',
    createdAt: expect.any(Date),
    diskMib: expect.any(Number),
    sizeBytes: expect.any(Number),
  });

  expect(listed).toStrictEqual([made]);
});
