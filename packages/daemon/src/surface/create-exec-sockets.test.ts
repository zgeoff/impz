import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { seedProjectImp } from '../test-utils/platform/seed-project-imp';
import { tryExecSocket } from '../test-utils/surface/try-exec-socket';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { rootToken: 'root-token' });

  return Object.assign(harness, { port: new URL(harness.url).port });
}

test.each([
  ['no ticket and no token', '', {}],
  ['the token in the query', 'token=root-token', {}],
  ['a ticket impd never issued', 'ticket=not-a-ticket', {}],
  ['an empty ticket', 'ticket=', {}],
  [
    'a ticket impd never issued beside a valid bearer',
    'ticket=not-a-ticket',
    { authorization: 'Bearer root-token' },
  ],
  ['a bearer token impd does not know', '', { authorization: 'Bearer not-a-token' }],
  ['a bearer header with no token', '', { authorization: 'Bearer' }],
  ['the token under the basic scheme', '', { authorization: 'Basic cm9vdC10b2tlbg==' }],
])('it refuses an exec socket with %s', async (_label, query, headers) => {
  const ctx = await setupTest();
  const reply = await tryExecSocket(ctx.port, query, 'dev', headers);

  expect(reply).toBe('rejected');
});

test('it opens an exec socket for a valid bearer token', async () => {
  const ctx = await setupTest();
  const reply = await tryExecSocket(ctx.port, '', 'dev', { authorization: 'Bearer root-token' });

  expect(JSON.parse(reply)).toMatchObject({ type: 'error', code: 'NOT_FOUND' });
});

test.each([
  ['prod', 'exec'],
  ['ghost', 'exec'],
  ['dev-a', 'read'],
] as const)(
  'it refuses a exec socket into %s on a %s token outside its grant',
  async (name, scope) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');
    await ctx.client.imps.create({ name: 'prod' });
    await ctx.client.imps.create({ name: 'dev-a' });

    const made = await ctx.client.tokens.create({ name: 'agent', scope, imps: ['dev-*'] });

    const reply = await tryExecSocket(ctx.port, '', name, {
      authorization: `Bearer ${made.secret}`,
    });

    expect(JSON.parse(reply)).toMatchObject({
      type: 'error',
      code: 'FORBIDDEN',
      message: `token agent may not exec in imp ${name}`,
    });
  },
);

test('it lets a exec socket into an imp the token’s grant covers', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.imps.create({ name: 'dev-a' });

  const made = await ctx.client.tokens.create({ name: 'agent', scope: 'exec', imps: ['dev-*'] });

  const name = 'dev-a';

  const reply = await tryExecSocket(ctx.port, '', name, { authorization: `Bearer ${made.secret}` });

  // the imp is not running, so the start reaches the backend and fails there
  expect(JSON.parse(reply)).toMatchObject({
    type: 'error',
    message: expect.stringContaining('ENOENT'),
  });
});

test('it reads NOT_FOUND on an exec socket into a missing imp the token’s grant covers', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'agent', scope: 'exec', imps: ['dev-*'] });

  const reply = await tryExecSocket(ctx.port, '', 'dev-ghost', {
    authorization: `Bearer ${made.secret}`,
  });

  expect(JSON.parse(reply)).toMatchObject({ type: 'error', code: 'NOT_FOUND' });
});

test('it reads NOT_FOUND on an exec socket into a name that only an imp in a project holds', async () => {
  const ctx = await setupTest();

  await seedProjectImp({ db: ctx.impd.db }, { name: 'dev-a', project: 'team' });

  const made = await ctx.client.tokens.create({ name: 'agent', scope: 'exec', imps: ['dev-*'] });

  const reply = await tryExecSocket(ctx.port, '', 'dev-a', {
    authorization: `Bearer ${made.secret}`,
  });

  expect(JSON.parse(reply)).toMatchObject({
    type: 'error',
    code: 'NOT_FOUND',
    message: 'imp dev-a not found',
  });
});

test('it opens an exec socket into an imp in a project by its project and name', async () => {
  const ctx = await setupTest();

  await seedProjectImp(
    { db: ctx.impd.db, impd: ctx.impd, createTestImage: ctx.createTestImage },
    { name: 'pr-142', project: 'shop', isRunning: true },
  );

  const reply = await tryExecSocket(ctx.port, '', 'shop/pr-142', {
    authorization: 'Bearer root-token',
  });

  // the test impd runs no guest, so a call that found the imp fails reaching its agent
  expect(JSON.parse(reply)).toMatchObject({
    type: 'error',
    message: expect.stringContaining('vsock.sock'),
  });
});

test('it redeems an exec ticket issued by an imp ID with the imp’s project and name', async () => {
  const ctx = await setupTest();

  const seeded = await seedProjectImp(
    { db: ctx.impd.db, impd: ctx.impd, createTestImage: ctx.createTestImage },
    { name: 'pr-142', project: 'shop', isRunning: true },
  );

  const issued = await ctx.client.exec.ticket({ name: seeded.id });
  const reply = await tryExecSocket(ctx.port, `ticket=${issued.ticket}`, 'shop/pr-142');

  expect(JSON.parse(reply)).toMatchObject({
    type: 'error',
    message: expect.stringContaining('vsock.sock'),
  });
});
