import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { waitForChangeEnd } from './wait-for-change-end';
import { waitForCheckpoint } from './wait-for-checkpoint';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack);

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  return { client: ctx.buildRawClient(TEST_TOKEN), advance: ctx.advance };
}

test('it returns the checkpoint that impd answered with', async () => {
  const ctx = await setupTest();

  const changed = await ctx.client.checkpoints.create({
    name: 'dev',
    label: 'clean',
    waitSeconds: 25,
  });

  const checkpoint = await waitForCheckpoint(ctx.client, changed);

  expect(changed.result).toStrictEqual(checkpoint);
});

test('it finds no checkpoint once its own is removed, although the imp has a newer one', async () => {
  const ctx = await setupTest();
  const changed = await ctx.client.checkpoints.create({ name: 'dev', label: 'mine' });

  await waitForChangeEnd(ctx.client, changed);

  await ctx.client.checkpoints.remove({ name: 'dev', checkpoint: 'mine' });

  ctx.advance(1000);

  await ctx.client.checkpoints.create({ name: 'dev', label: 'newer', waitSeconds: 25 });

  await expect(waitForCheckpoint(ctx.client, changed)).rejects.toThrowWithMessage(
    Error,
    'the checkpoint was made, but is gone again',
  );
});

test('it finds the checkpoint of its own operation beside one from the same moment and a newer one', async () => {
  const ctx = await setupTest();

  await ctx.client.checkpoints.create({ name: 'dev', label: 'older', waitSeconds: 25 });

  const changed = await ctx.client.checkpoints.create({ name: 'dev', label: 'mine' });

  await waitForChangeEnd(ctx.client, changed);

  ctx.advance(1000);

  await ctx.client.checkpoints.create({ name: 'dev', label: 'newer', waitSeconds: 25 });

  const checkpoint = await waitForCheckpoint(ctx.client, changed);

  expect([changed.state, checkpoint.label]).toStrictEqual(['running', 'mine']);
});
