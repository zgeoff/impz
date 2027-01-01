import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from './create-ready-imp';
import { startTestImpd } from './start-test-impd';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack);

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  return ctx;
}

test('it returns the imp once each change is done', async () => {
  const ctx = await setupTest();
  const slept = await ctx.client.imps.sleep({ name: 'dev' });
  const woken = await ctx.client.imps.wake({ name: 'dev' });
  const stopped = await ctx.client.imps.stop({ name: 'dev' });
  const started = await ctx.client.imps.start({ name: 'dev' });

  expect([slept.state, woken.state, stopped.state, started.state]).toStrictEqual([
    'sleeping',
    'running',
    'stopped',
    'running',
  ]);
});

test('it throws the failure of a change that had begun', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.stop({ name: 'dev' });

  ctx.fake.queue('boot', 'fail');

  await expect(ctx.client.imps.start({ name: 'dev' })).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
    data: { operationId: expect.any(String) },
  });
});

test('it throws the same failure for a removal that parks after the call has answered', async () => {
  const ctx = await setupTest();

  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  const held = ctx.fake.hold('stop');
  const removing = ctx.client.imps.remove({ name: 'dev' });

  await held.reached;

  ctx.advance(25_000);
  held.release();

  await expect(removing).rejects.toMatchObject({
    code: 'PARKED',
    message: 'The removal needs recovery before it can finish.',
    data: { operationId: expect.any(String) },
  });
});
