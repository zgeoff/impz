import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { claimFreePorts } from '@zgeoff/testing/process';
import { Elysia } from 'elysia';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { buildMockImpRecord } from '../test-utils/imps/build-mock-imp-record';
import { seedProjectImp } from '../test-utils/platform/seed-project-imp';
import { tryTunnelSocket } from '../test-utils/surface/try-exec-socket';
import { createTunnelSocketRoute } from './create-tunnel-socket-route';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { rootToken: 'root-token' });

  return Object.assign(harness, { port: new URL(harness.url).port });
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

    await createReadyImp(ctx.client, { name: 'prod' });
    await createReadyImp(ctx.client, { name: 'dev-a' });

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

  await createReadyImp(ctx.client, { name: 'dev-a' });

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

test('it reads NOT_FOUND on a tunnel socket into a name that only an imp in a project holds', async () => {
  const ctx = await setupTest();

  await seedProjectImp({ db: ctx.impd.db }, { name: 'dev-a', project: 'team' });

  const made = await ctx.client.tokens.create({ name: 'agent', scope: 'exec', imps: ['dev-*'] });

  const reply = await tryTunnelSocket(
    ctx.port,
    '',
    { authorization: `Bearer ${made.secret}` },
    'dev-a',
  );

  expect(JSON.parse(reply)).toMatchObject({ type: 'error', code: 'NOT_FOUND' });
});

// A name reaches no imp in a project through impd's own lookup, so this route runs on a lookup
// that hands back one.
test('it refuses a tunnel into an imp in a project for a dev-* token, as it refuses an imp outside the grant', async () => {
  const authenticated = buildMockPrincipal({
    grants: [{ scope: 'exec', on: { names: ['dev-*'] } }],
    display: 'agent',
  });

  const hidden = buildMockImpRecord({ name: 'dev-a', project: 'team' });

  const tunnels = createTunnelSocketRoute({
    imps: {
      readImpRecord: () => Promise.resolve(hidden),
      readImp: () => Promise.reject(new Error('the lookup reached the imp')),
      openDial: () => Promise.reject(new Error('the dial reached the imp')),
      openListener: () => Promise.reject(new Error('the listener reached the imp')),
      openAccept: () => Promise.reject(new Error('the accept reached the imp')),
    },
    audit: { record: () => {} },
    now: () => 1_000_000,
    readCaller: () => Promise.resolve(authenticated),
    closeOnRevocation: () => () => {},
  });

  const port = claimFreePorts(1).take();

  const app = new Elysia().use(tunnels.route).listen({ hostname: '127.0.0.1', port });

  onTestFinished(() => app.stop(true));

  const reply = await tryTunnelSocket(String(port), '', {}, 'dev-a');

  expect(JSON.parse(reply)).toMatchObject({
    type: 'error',
    code: 'FORBIDDEN',
    message: 'token agent may not open a tunnel into imp dev-a',
  });
});

test('it opens a tunnel socket into an imp in a project by its project and name', async () => {
  const ctx = await setupTest();

  await seedProjectImp(
    { db: ctx.impd.db, impd: ctx.impd, createTestImage: ctx.createTestImage },
    { name: 'pr-142', project: 'shop', isRunning: true },
  );

  const reply = await tryTunnelSocket(
    ctx.port,
    '',
    { authorization: 'Bearer root-token' },
    'shop/pr-142',
  );

  // the test impd runs no guest, so an open that found the imp fails reaching it
  expect(JSON.parse(reply)).toMatchObject({ type: 'error', code: 'AGENT_OUTDATED' });
});
