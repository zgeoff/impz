import { expect, jest, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { captureImpdLogs } from '../test-utils/platform/capture-impd-logs';
import { seedProjectImp } from '../test-utils/platform/seed-project-imp';
import { tryExecSocket } from '../test-utils/surface/try-exec-socket';
import { buildTestVmPaths } from '../test-utils/vm/build-test-vm-paths';
import { startHoldingVsock } from '../test-utils/vm/start-holding-vsock';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { rootToken: 'root-token' });

  return Object.assign(harness, { stack, port: new URL(harness.url).port });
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

    await createReadyImp(ctx.client, { name: 'prod' });
    await createReadyImp(ctx.client, { name: 'dev-a' });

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

  await createReadyImp(ctx.client, { name: 'dev-a' });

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

test('it answers an exec whose agent never answers the connection with BAD_GATEWAY and the imp and op', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const vsock = await startHoldingVsock(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    connections: 1,
    stack: ctx.stack,
  });

  jest.useFakeTimers();

  onTestFinished(() => {
    jest.useRealTimers();
  });

  const trying = tryExecSocket(ctx.port, '', 'dev', {
    authorization: 'Bearer root-token',
  });

  await vsock.connected;

  jest.advanceTimersByTime(10_000);

  const reply = await trying;

  expect(JSON.parse(reply)).toStrictEqual({
    type: 'error',
    code: 'BAD_GATEWAY',
    message: expect.stringMatching(
      /^dev: the agent connection for exec failed: (?:vsock handshake timed out|agent connection timed out after 10000 ms) \((?:the dial was )?at the awaiting-ok stage after \d+ ms\)$/u,
    ),
  });

  expect(
    logs.filter((line) => line.includes('the agent connection for exec failed')),
  ).toStrictEqual([
    'WARNING impd.imps imp=dev the agent connection for exec failed at the awaiting-ok stage after 10000 ms',
  ]);
});
