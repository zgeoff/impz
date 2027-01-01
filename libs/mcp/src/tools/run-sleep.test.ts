import { expect, onTestFinished, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { waitFor } from '@zgeoff/testing';
import { buildStubAfter } from '../test-utils/build-stub-after';
import { runSleep } from './run-sleep';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const impd = await startTestImpd(stack);

  await impd.createTestImage('ubuntu');

  await createReadyImp(impd.client, { name: 'dev' });

  const timers = buildStubAfter();

  const cancel = new AbortController();

  return {
    client: impd.client,
    fake: impd.fake,
    advance: impd.advance,
    timers,
    cancel,
    context: {
      client: createImpClient({ url: impd.url, token: TEST_TOKEN }),
      after: timers.after,
      waitSignal: cancel.signal,
    },
  };
}

test('it says that the imp sleeps', async () => {
  const ctx = await setupTest();

  await expect(runSleep(ctx.context, 'dev')).resolves.toBe('dev is sleeping.');

  expect(ctx.timers.countPending(25_000)).toBe(0);
});

test('it says that the imp sleeps when the save outlasts the first wait', async () => {
  const ctx = await setupTest();

  const held = ctx.fake.hold('sleep');
  const sleeping = runSleep(ctx.context, 'dev');

  await held.reached;

  ctx.advance(25_000);

  await waitFor(() => {
    expect(ctx.timers.countPending(25_000)).toBe(1);
  });

  held.release();

  await expect(sleeping).resolves.toBe('dev is sleeping.');
});

test('it says that the save is pending after both waits, and the save goes on', async () => {
  const ctx = await setupTest();

  const held = ctx.fake.hold('sleep');
  const sleeping = runSleep(ctx.context, 'dev');

  await held.reached;

  ctx.advance(25_000);

  await waitFor(() => {
    expect(ctx.timers.countPending(25_000)).toBe(1);
  });

  ctx.timers.fire(25_000);

  const answer = await sleeping;

  held.release();

  await waitFor(async () => {
    const imp = await ctx.client.imps.get({ name: 'dev' });

    expect(imp.state).toBe('sleeping');
  });

  expect(answer).toBe('pending: impd is still saving dev. Call imp_inspect to see its state.');
});

test('it throws the code of a sleep that impd refuses', async () => {
  const ctx = await setupTest();

  await expect(runSleep(ctx.context, 'ghost')).rejects.toMatchObject({ code: 'NOT_FOUND' });
});
