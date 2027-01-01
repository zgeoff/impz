import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { OperationError } from './operation-error';
import { waitForChangeEnd } from './wait-for-change-end';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack);

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  return { client: ctx.buildRawClient(TEST_TOKEN), fake: ctx.fake };
}

test('it returns at once for a change that was done when impd answered', async () => {
  const ctx = await setupTest();
  const changed = await ctx.client.imps.update({ name: 'dev', labels: { tier: 'web' } });

  await expect(waitForChangeEnd(ctx.client, changed)).resolves.toBeNull();
});

test('it follows a removal until the imp is gone', async () => {
  const ctx = await setupTest();

  const held = ctx.fake.hold('stop');

  const removed = await ctx.client.imps.remove({ name: 'dev' });

  const waiting = waitForChangeEnd(ctx.client, removed);

  await held.reached;

  held.release();

  const ended = await waiting;
  const imps = await ctx.client.imps.list();

  expect([removed.state, ended?.state]).toStrictEqual(['running', 'succeeded']);
  expect(imps).toBeEmpty();
});

test('it throws the code and message of a removal that is parked', async () => {
  const ctx = await setupTest();

  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  const removed = await ctx.client.imps.remove({ name: 'dev', waitSeconds: 25 });

  const waiting = waitForChangeEnd(ctx.client, removed);

  await expect(waiting).rejects.toBeInstanceOf(OperationError);

  await expect(waiting).rejects.toMatchObject({
    code: 'PARKED',
    message: 'The removal needs recovery before it can finish.',
  });
});
