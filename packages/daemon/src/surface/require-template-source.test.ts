import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  // a frozen clock gives every imp and image the same creation time
  const harness = await startTestImpd(stack, { frozenClockMs: Date.UTC(2026, 0, 1) });

  await harness.createTestImage('base-1');

  return { client: harness.client, buildClient: harness.buildClient };
}

test('#requireTemplateSource refuses a scoped caller the template of an imp that another imp replaced at the same moment', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.create({ name: 'dev-src', image: 'base-1' });
  await ctx.client.images.add({ imp: 'dev-src', name: 'tpl' });
  await ctx.client.imps.destroy({ name: 'dev-src' });
  await ctx.client.imps.create({ name: 'dev-src', image: 'base-1' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = ctx.buildClient(made.secret).imps.create({ name: 'dev-a', image: 'tpl' });

  expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});
