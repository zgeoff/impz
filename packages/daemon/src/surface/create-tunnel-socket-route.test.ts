import { expect, onTestFinished, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { tryTunnelSocket } from '../test-utils/surface/try-exec-socket';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { rootToken: 'root-token' });

  return Object.assign(harness, {
    port: new URL(harness.url).port,
    client: createImpClient({ url: harness.url, token: 'root-token' }),
  });
}

test.each([
  ['no token', '', {}],
  ['the token in the query', 'token=root-token', {}],
  ['a ticket in place of a token', 'ticket=not-a-ticket', {}],
  ['a bearer token impd does not know', '', { authorization: 'Bearer not-a-token' }],
  ['a bearer header with no token', '', { authorization: 'Bearer' }],
  ['the token under the basic scheme', '', { authorization: 'Basic cm9vdC10b2tlbg==' }],
])('it refuses a tunnel socket with %s', async (_label, query, headers) => {
  const ctx = await setupTest();
  const reply = await tryTunnelSocket(ctx.port, query, headers);

  expect(reply).toBe('rejected');
});

test('it opens a tunnel socket for a valid bearer token', async () => {
  const ctx = await setupTest();
  const reply = await tryTunnelSocket(ctx.port, '', { authorization: 'Bearer root-token' });

  expect(JSON.parse(reply)).toMatchObject({ type: 'error', code: 'NOT_FOUND' });
});

test.each([
  ['prod', 'exec'],
  ['ghost', 'exec'],
  ['dev-a', 'read'],
] as const)(
  'it refuses a tunnel socket into %s on a %s token outside its grant',
  async (name, scope) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');
    await ctx.client.imps.create({ name: 'prod' });
    await ctx.client.imps.create({ name: 'dev-a' });

    const made = await ctx.client.tokens.create({ name: 'agent', scope, imps: ['dev-*'] });

    const reply = await tryTunnelSocket(
      ctx.port,
      '',
      { authorization: `Bearer ${made.secret}` },
      name,
    );

    expect(JSON.parse(reply)).toMatchObject({
      type: 'error',
      code: 'FORBIDDEN',
      message: `token agent may not open a tunnel into imp ${name}`,
    });
  },
);

test('it lets a tunnel socket into an imp the token’s grant covers', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'dev-a' });

  const made = await ctx.client.tokens.create({ name: 'agent', scope: 'exec', imps: ['dev-*'] });

  const name = 'dev-a';

  const reply = await tryTunnelSocket(
    ctx.port,
    '',
    { authorization: `Bearer ${made.secret}` },
    name,
  );

  // the imp is not running, so the open reaches the backend and fails there
  expect(JSON.parse(reply)).toMatchObject({ type: 'error', code: 'AGENT_OUTDATED' });
});
