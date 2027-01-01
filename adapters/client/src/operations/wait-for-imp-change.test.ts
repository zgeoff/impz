import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { OperationError } from './operation-error';
import { waitForImpChange } from './wait-for-imp-change';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack);

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  return { client: ctx.buildRawClient(TEST_TOKEN), settled: ctx.client, fake: ctx.fake };
}

test('it returns the imp that came with the answer', async () => {
  const ctx = await setupTest();
  const changed = await ctx.client.imps.sleep({ name: 'dev', waitSeconds: 25 });
  const imp = await waitForImpChange(ctx.client, changed);

  expect(imp).toBe(changed.result ?? imp);
  expect(changed.result?.state).toBe('sleeping');
});

test('it follows work that runs on to its end', async () => {
  const ctx = await setupTest();

  const held = ctx.fake.hold('sleep');

  const changed = await ctx.client.imps.sleep({ name: 'dev' });

  const waiting = waitForImpChange(ctx.client, changed);

  await held.reached;

  held.release();

  const imp = await waiting;

  expect([changed.state, imp.state]).toStrictEqual(['running', 'sleeping']);
});

test('it returns the imp of a wake that booted cold because its memory did not load', async () => {
  const ctx = await setupTest();

  await ctx.settled.imps.sleep({ name: 'dev' });

  ctx.fake.queue('load', 'fail');

  const changed = await ctx.client.imps.wake({ name: 'dev' });
  const imp = await waitForImpChange(ctx.client, changed);

  expect([changed.state, imp.state]).toStrictEqual(['running', 'running']);
});

test('it throws the failure of work that ended while it was followed', async () => {
  const ctx = await setupTest();

  await ctx.settled.imps.stop({ name: 'dev' });

  ctx.fake.queue('boot', 'fail');

  const changed = await ctx.client.imps.start({ name: 'dev' });

  const waiting = waitForImpChange(ctx.client, changed);

  await expect(waiting).rejects.toBeInstanceOf(OperationError);
});

test('it throws the failure of a start though another start has brought the imp up since', async () => {
  const ctx = await setupTest();

  await ctx.settled.imps.stop({ name: 'dev' });

  ctx.fake.queue('boot', 'fail');

  const changed = await ctx.client.imps.start({ name: 'dev' });

  await Promise.allSettled([waitForImpChange(ctx.client, changed)]);
  await ctx.settled.imps.start({ name: 'dev' });

  await expect(waitForImpChange(ctx.client, changed)).rejects.toBeInstanceOf(OperationError);
});

test('it throws the failure of work that had ended when impd answered', async () => {
  const ctx = await setupTest();

  await ctx.settled.imps.stop({ name: 'dev' });

  ctx.fake.queue('boot', 'fail');

  const changed = await ctx.client.imps.start({ name: 'dev', waitSeconds: 25 });

  const waiting = waitForImpChange(ctx.client, changed);

  await expect(waiting).rejects.toBeInstanceOf(OperationError);

  expect(changed.state).toBe('failed');

  await expect(waiting).rejects.toMatchObject({
    code: changed.error?.code,
    message: changed.error?.message,
  });
});

test('it ends the wait on its signal and leaves the work running', async () => {
  const ctx = await setupTest();

  const held = ctx.fake.hold('sleep');

  const changed = await ctx.client.imps.sleep({ name: 'dev' });

  const stopper = new AbortController();

  const waiting = waitForImpChange(ctx.client, changed, { signal: stopper.signal });

  await held.reached;

  stopper.abort();

  await expect(waiting).rejects.toThrow();

  held.release();

  const imp = await waitForImpChange(ctx.client, changed);

  expect(imp.state).toBe('sleeping');
});
