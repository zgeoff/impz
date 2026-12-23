import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from './create-ready-imp';
import { startTestImpd } from './start-test-impd';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack);

  await ctx.createTestImage('ubuntu');

  return ctx;
}

test('it returns the imp once it runs', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  expect([imp.name, imp.state]).toStrictEqual(['dev', 'running']);
});

test('it throws when the create fails', async () => {
  const ctx = await setupTest();

  ctx.fake.queue('boot', 'fail');

  const creating = createReadyImp(ctx.client, { name: 'dev' });

  await expect(creating).rejects.toMatchObject({ code: 'CREATE_FAILED' });
});
