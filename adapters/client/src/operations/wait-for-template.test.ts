import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { waitForChangeEnd } from './wait-for-change-end';
import { waitForTemplate } from './wait-for-template';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack);

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  return { client: ctx.buildRawClient(TEST_TOKEN) };
}

test('it returns the template that impd answered with', async () => {
  const ctx = await setupTest();

  const changed = await ctx.client.templates.create({
    imp: 'dev',
    name: 'tools',
    waitSeconds: 25,
  });

  const template = await waitForTemplate(ctx.client, changed, { name: 'tools' });

  expect(changed.result).toStrictEqual(template);
});

test('it waits for a template that impd still makes, and returns its image', async () => {
  const ctx = await setupTest();
  const changed = await ctx.client.templates.create({ imp: 'dev', name: 'tools' });
  const template = await waitForTemplate(ctx.client, changed, { name: 'tools' });

  expect([changed.state, template.ref]).toStrictEqual(['running', 'imp:dev']);
});

test('it finds no template once it is removed', async () => {
  const ctx = await setupTest();
  const changed = await ctx.client.templates.create({ imp: 'dev', name: 'tools' });

  await waitForChangeEnd(ctx.client, changed);

  await ctx.client.images.remove({ name: 'tools' });

  await expect(waitForTemplate(ctx.client, changed, { name: 'tools' })).rejects.toThrowWithMessage(
    Error,
    'the template was made, but is gone again',
  );
});
