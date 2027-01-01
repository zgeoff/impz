import { expect, onTestFinished, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import { createMoveHosts, createUbuntuImage } from '@impz/daemon/test-utils';
import type { MoveHostsOptions } from '@impz/daemon/test-utils';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { registerMoveRemoval } from './register-move-removal';

async function setupTest(options: Readonly<MoveHostsOptions> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const hosts = await createMoveHosts(stack, options);

  const sendSourceRequest = (request: Request) => hosts.source.impd.api.app.handle(request);
  const sendTargetRequest = (request: Request) => hosts.target.impd.api.app.handle(request);

  const clients = {
    source: createImpClient({
      url: 'http://impd.test',
      token: TEST_TOKEN,
      fetch: sendSourceRequest,
    }),
    target: createImpClient({
      url: 'http://impd.test',
      token: TEST_TOKEN,
      fetch: sendTargetRequest,
    }),
  };

  return { hosts, clients };
}

test('it removes the imp from the target once a move has committed it there', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.hosts.source);
  await createUbuntuImage(ctx.hosts.target);

  await ctx.hosts.source.imps.createImp({
    name: 'e2e-x-dev',
    image: await ctx.hosts.source.images.resolveImage('ubuntu'),
    diskMib: 1,
  });

  await ctx.clients.source.imps.stop({ name: 'e2e-x-dev', waitSeconds: 25 });

  const cleanup = new AsyncDisposableStack();

  registerMoveRemoval(cleanup, false, ctx.clients, 'e2e-x-dev');

  await ctx.hosts.runMove('e2e-x-dev');
  await cleanup.disposeAsync();

  const sourceImps = await ctx.clients.source.imps.list();
  const targetImps = await ctx.clients.target.imps.list();

  expect({ sourceImps, targetImps }).toStrictEqual({ sourceImps: [], targetImps: [] });
});

test('it removes the imp from the target when the removal on the source fails', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.hosts.source);
  await createUbuntuImage(ctx.hosts.target);

  await ctx.hosts.source.imps.createImp({
    name: 'e2e-x-dev',
    image: await ctx.hosts.source.images.resolveImage('ubuntu'),
    diskMib: 1,
  });

  await ctx.clients.source.imps.stop({ name: 'e2e-x-dev', waitSeconds: 25 });
  await ctx.hosts.runMove('e2e-x-dev');

  const sendStrangerRequest = (request: Request) => ctx.hosts.source.impd.api.app.handle(request);

  const stranger = createImpClient({
    url: 'http://impd.test',
    token: 'not-a-token',
    fetch: sendStrangerRequest,
  });

  const cleanup = new AsyncDisposableStack();

  registerMoveRemoval(
    cleanup,
    false,
    { source: stranger, target: ctx.clients.target },
    'e2e-x-dev',
  );

  await expect(cleanup.disposeAsync()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const targetImps = await ctx.clients.target.imps.list();

  expect(targetImps).toBeEmpty();
});

test('it keeps the imp with --keep', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.hosts.source);
  await createReadyImp(ctx.clients.source, { name: 'e2e-x-dev', image: 'ubuntu' });

  const cleanup = new AsyncDisposableStack();

  registerMoveRemoval(cleanup, true, ctx.clients, 'e2e-x-dev');

  await cleanup.disposeAsync();

  const sourceImps = await ctx.clients.source.imps.list();

  expect(sourceImps.map((imp) => imp.name)).toStrictEqual(['e2e-x-dev']);
});
