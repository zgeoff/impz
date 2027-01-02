import { expect, onTestFinished, test } from 'bun:test';
import { buildThrowingCommands } from './build-throwing-commands';
import { startTestImpd } from './start-test-impd';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack);

  return Object.assign(ctx, { commands: buildThrowingCommands(ctx.impd.imps) });
}

test('it answers as the command does', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'fern' });
  const stopped = await ctx.commands.stopImp({ id: imp.id, by: 'impd' });

  expect(stopped).toMatchObject({ id: imp.id, state: 'stopped' });
});

test('it throws a command that impd refuses', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'fern', start: false });

  await expect(ctx.commands.sleepImp({ id: imp.id, by: 'impd' })).rejects.toMatchObject({
    code: 'INVALID_STATE',
    data: { state: 'stopped', allowed: ['running'] },
  });
});
