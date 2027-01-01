import { expect, jest, mock, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import { decodeJsonPayload } from '@impz/agent-protocol';
import { EXEC_PATH, procedureOwners } from '@impz/api';
import { createImpClient } from '@impz/client';
import type { TestExecHandler } from '@impz/testing';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { Procedure, call as callProcedure } from '@orpc/server';
import { isRecord } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { z } from 'zod';
import { readRequestFacts } from '../../api/read-request-facts';
import type { Principal } from '../../api/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import folders from '../../impd/generated-parts/folders.json' with { type: 'json' };
import { openStandaloneAccessTables } from '../../impd/open-standalone-access-tables';
import { readImpByName } from '../../platform/db/list-imps';
import { removeTokenRecord } from '../../services/access/storage/list-token-records';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildRemovedAfterAccessPrincipal } from '../../test-utils/identity/build-removed-after-access-principal';
import { listApiCalls } from '../../test-utils/identity/list-api-calls';
import { getStubPid } from '../../test-utils/imps/get-stub-pid';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { seedOperation } from '../../test-utils/platform/seed-operation';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { tryExecSocket } from '../../test-utils/surface/try-exec-socket';
import { tryImpdSocket } from '../../test-utils/surface/try-impd-socket';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { startHoldingVsock } from '../../test-utils/vm/start-holding-vsock';

async function setupTest(
  options: Pick<TestImpdOptions, 'wrapDatabase'> & { readonly customAgent?: boolean } = {},
) {
  const stack = new AsyncDisposableStack();

  // a test sets what the program in each session does
  const guest: { exec: TestExecHandler } = { exec: () => ({ code: 0 }) };

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    ...options,
    rootToken: 'root-token',
    ...(options.customAgent !== true && { guest: { exec: (run) => guest.exec(run) } }),
  });

  return Object.assign(harness, {
    stack,
    guest,
    port: new URL(harness.url).port,
    execClient: createImpClient({ url: harness.url, token: 'root-token' }),

    // asks for a ticket to `dev` as the principal, past the sign-in of a request
    askTicketAs: async (principal: Principal): Promise<unknown> => {
      const node = ['exec', 'ticket'].reduce<unknown>(
        (parent, segment) => (isRecord(parent) ? parent[segment] : undefined),
        harness.impd.api.router,
      );

      invariant(node instanceof Procedure, 'exec.ticket is no procedure');

      const ticket: unknown = await callProcedure(
        node,
        { name: 'dev' },
        { context: { principal, ends: null }, path: ['exec', 'ticket'] },
      );

      return ticket;
    },

    // the audit rows are written after the answer, so this waits for the first
    readTicketOutcomes: () =>
      waitFor(async () => {
        const calls = await listApiCalls(harness.db, null, 100, null);

        const tickets = calls.filter((call) => call.procedure === 'exec.ticket');

        expect(tickets).not.toBeEmpty();

        return tickets.map((call) => call.outcome);
      }),
  });
}

test('it registers the exec socket, ticket and file calls as the commands feature', async () => {
  const ctx = await setupTest();

  const commands = ctx.impd.parts.find((part) => part.name === 'commands');

  expect(ctx.impd.parts.map((part) => part.name).toSorted()).toStrictEqual<string[]>(
    Object.keys(folders).toSorted(),
  );

  expect(commands?.routes?.map((route) => route.path)).toStrictEqual([EXEC_PATH]);

  expect(procedureOwners).toMatchObject({
    'exec.ticket': 'commands',
    'files.write': 'commands',
    'files.remove': 'commands',
  });
});

test('it refuses to open a bearer socket whose token was narrowed after authentication', async () => {
  const ctx = await setupTest();

  const route = ctx.impd.parts.find((part) => part.name === 'commands')?.routes?.[0];

  invariant(route && 'upgrade' in route);

  const principal = buildMockPrincipal({ revokedBy: ['worker'] });
  const ended = ctx.impd.revocations.readSignal('worker');

  invariant(ended);

  const request = new Request('http://impd.test/exec');

  const facts = readRequestFacts(request, {
    listener: 'api',
    peerAddress: null,
    takesCookies: false,
  });

  const open = await route.upgrade(request, facts, () => Promise.resolve({ principal, ended }));

  invariant(open);

  ctx.impd.revocations.end('worker');

  const close = mock<(code?: number, reason?: string) => void>(() => {});

  const session = open({
    close,
    sendText: () => {},
    sendBinary: () => true,
    readBufferedAmount: () => 0,
  });

  expect({ session, calls: close.mock.calls }).toStrictEqual({
    session: null,
    calls: [[1008, 'the token was removed']],
  });
});

test.each([
  [
    'accessible',
    'dev',
    'dev',
    { type: 'error', code: 'FORBIDDEN', message: expect.toInclude('expired') },
  ],
  [
    'out of its sight',
    'dev',
    'other',
    { type: 'error', code: 'FORBIDDEN', message: expect.toInclude('expired') },
  ],
  [
    'missing',
    'other',
    'other',
    {
      type: 'error',
      code: 'NOT_FOUND',
      message: 'imp dev not found',
      data: { kind: 'imp', name: 'dev' },
    },
  ],
] as const)(
  'it refuses an expired bearer when the target imp is %s',
  async (_case, seeded, granted, expected) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    await createReadyImp(ctx.client, { name: seeded });

    const route = ctx.impd.parts.find((part) => part.name === 'commands')?.routes?.[0];

    invariant(route && 'upgrade' in route);

    const principal = buildMockPrincipal({
      display: 'worker',
      revokedBy: [],
      expiresAt: ctx.now() + 30_000,
      grants: [{ scope: 'exec', on: { names: [granted] } }],
    });

    const request = new Request('http://impd.test/exec');

    const facts = readRequestFacts(request, {
      listener: 'api',
      peerAddress: null,
      takesCookies: false,
    });

    const caller = { principal, ended: new AbortController().signal };

    const open = await route.upgrade(request, facts, () => Promise.resolve(caller));

    invariant(open);

    const reply = Promise.withResolvers<string>();

    const session = open({
      close: () => {},
      sendText: reply.resolve,
      sendBinary: () => true,
      readBufferedAmount: () => 0,
    });

    invariant(session);
    onTestFinished(session.close);

    ctx.advance(30_000);
    session.receive(JSON.stringify({ type: 'start', name: 'dev', argv: ['true'], tty: false }));

    const response = await reply.promise;

    expect(JSON.parse(response)).toStrictEqual(expected);
  },
);

test('it closes a live exec with 1008 and ends its guest use when its token is removed', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const made = await ctx.client.tokens.create({ name: 'worker', scope: 'exec' });

  const socket = new WebSocket(`ws://127.0.0.1:${ctx.port}/exec`, {
    headers: { authorization: `Bearer ${made.secret}` },
  });

  onTestFinished(() => {
    socket.close();
  });

  const closed = Promise.withResolvers<CloseEvent>();

  socket.addEventListener('close', closed.resolve, { once: true });

  await once(socket, 'open');

  const started = once(socket, 'message');

  socket.send(JSON.stringify({ type: 'start', name: 'dev', argv: ['true'], tty: false }));

  await started;

  const usesWhileOpen = ctx.imps.tracker.count(imp.id, 'exec');

  await ctx.client.tokens.remove({ name: 'worker' });

  const event = await closed.promise;

  await waitFor(() => {
    expect(ctx.imps.tracker.count(imp.id, 'exec')).toBe(0);
  });

  expect({ code: event.code, usesWhileOpen }).toStrictEqual({ code: 1008, usesWhileOpen: 1 });
});

test('it closes an exec that is still opening and ends its guest use when its token is removed', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const made = await ctx.client.tokens.create({ name: 'worker', scope: 'exec' });

  const dialled = Promise.withResolvers<void>();
  const hungUp = Promise.withResolvers<void>();

  // an agent that takes the start and never answers it
  await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (guestSocket) => {
      guestSocket.once('close', () => {
        hungUp.resolve();
      });

      dialled.resolve();
    },
    { stack: ctx.stack },
  );

  const socket = new WebSocket(`ws://127.0.0.1:${ctx.port}/exec`, {
    headers: { authorization: `Bearer ${made.secret}` },
  });

  onTestFinished(() => {
    socket.close();
  });

  const closed = Promise.withResolvers<CloseEvent>();

  socket.addEventListener('close', closed.resolve, { once: true });

  await once(socket, 'open');

  socket.send(JSON.stringify({ type: 'start', name: 'dev', argv: ['true'], tty: false }));

  await dialled.promise;

  const usesWhileOpening = ctx.imps.tracker.count(imp.id, 'exec');

  await ctx.client.tokens.remove({ name: 'worker' });

  const event = await closed.promise;

  await hungUp.promise;

  await waitFor(() => {
    expect(ctx.imps.tracker.count(imp.id, 'exec')).toBe(0);
  });

  expect({ code: event.code, usesWhileOpening }).toStrictEqual({ code: 1008, usesWhileOpening: 1 });
});

test('it closes a live exec with 1012 and releases its guest use before shutdown sleep', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const socket = new WebSocket(`ws://127.0.0.1:${ctx.port}/exec`, {
    headers: { authorization: 'Bearer root-token' },
  });

  onTestFinished(() => {
    socket.close();
  });

  const closed = Promise.withResolvers<CloseEvent>();

  socket.addEventListener('close', closed.resolve, { once: true });

  await once(socket, 'open');

  const started = Promise.withResolvers<string>();

  socket.addEventListener(
    'message',
    (event) => {
      started.resolve(String(event.data));
    },
    { once: true },
  );

  socket.send(JSON.stringify({ type: 'start', name: 'dev', argv: ['true'], tty: false }));

  const firstMessage = await started.promise;

  expect(JSON.parse(firstMessage)).toMatchObject({ type: 'started' });
  expect(ctx.imps.tracker.count(imp.id, 'exec')).toBe(1);

  const writing = ctx.fake.holdCall('writeMemory', 'before');
  const stopping = ctx.impd.stop({ sleepImps: true });

  try {
    const at = await Promise.race([writing.reached, stopping]);

    const usesAtSleep = ctx.imps.tracker.count(imp.id, 'exec');

    expect(at).toBeUndefined();

    const event = await closed.promise;

    expect({
      code: event.code,
      reason: event.reason,
      uses: usesAtSleep,
    }).toStrictEqual({ code: 1012, reason: 'impd is restarting', uses: 0 });
  } finally {
    writing.release();

    await stopping;
  }
});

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

test('it gives a hidden imp and the same absent imp identical exec refusals', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'prod' });

  const made = await ctx.client.tokens.create({ name: 'agent', scope: 'exec', imps: ['dev-*'] });

  const headers = { authorization: `Bearer ${made.secret}` };

  const hidden = await tryExecSocket(ctx.port, '', 'prod', headers);

  await ctx.client.imps.remove({ name: 'prod' });

  await expect(ctx.client.imps.get({ name: 'prod' })).rejects.toMatchObject({ code: 'NOT_FOUND' });

  const missing = await tryExecSocket(ctx.port, '', 'prod', headers);

  expect([JSON.parse(hidden), JSON.parse(missing)]).toStrictEqual([
    {
      type: 'error',
      code: 'NOT_FOUND',
      message: 'imp prod not found',
      data: { kind: 'imp', name: 'prod' },
    },
    {
      type: 'error',
      code: 'NOT_FOUND',
      message: 'imp prod not found',
      data: { kind: 'imp', name: 'prod' },
    },
  ]);
});

test.each([
  {
    visibility: 'visible',
    isHidden: false,
    refusal: {
      code: 'MOVING',
      message: 'Held by another operation.',
      data: { retryAfterS: 30 },
    },
    ticket: { status: 'fulfilled' },
  },
  {
    visibility: 'hidden',
    isHidden: true,
    refusal: {
      code: 'NOT_FOUND',
      message: 'imp dev not found',
      data: { kind: 'imp', name: 'dev' },
    },
    ticket: { status: 'rejected', reason: { code: 'NOT_FOUND' } },
  },
])('it applies visibility to Commands requests on a $visibility claimed imp', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });

  await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const claimed = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token: owner.buildToken('work-item'),
        ownerMay: 'keep',
        isHidden: row.isHidden,
        refusal: buildRefused('MOVING', 'Held by another operation.', { retryAfterS: 30 }),
      }),
    );

    invariant(!isRefused(claimed));
  });

  const reply = await tryExecSocket(ctx.port, '', 'dev', { authorization: 'Bearer root-token' });

  const rpc = await Promise.allSettled([
    ctx.client.files.write({ name: 'dev', path: 'note', content: 'hello' }),
    ctx.client.files.remove({ name: 'dev', path: 'note' }),
    ctx.client.exec.ticket({ name: 'dev' }),
  ]);

  expect(rpc).toMatchObject([
    { status: 'rejected', reason: row.refusal },
    { status: 'rejected', reason: row.refusal },
    row.ticket,
  ]);

  expect(JSON.parse(reply)).toStrictEqual({ type: 'error', ...row.refusal });
});

test('it answers MOVED to an exec in an imp that this host handed over, and NOT_FOUND to a reader', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  await updateImpMove(ctx.db, imp.id, 'moved');

  const made = await ctx.client.tokens.create({ name: 'reader', scope: 'read', imps: ['dev'] });

  const replies = [
    await tryExecSocket(ctx.port, '', 'dev', { authorization: 'Bearer root-token' }),
    await tryExecSocket(ctx.port, '', 'dev', { authorization: `Bearer ${made.secret}` }),
  ];

  expect(replies.map((reply): unknown => JSON.parse(reply))).toStrictEqual([
    { type: 'error', code: 'MOVED', message: expect.toBeString(), data: { name: 'dev' } },
    {
      type: 'error',
      code: 'NOT_FOUND',
      message: 'imp dev not found',
      data: { kind: 'imp', name: 'dev' },
    },
  ]);
});

test('it hides a sleeping claimed imp from a token that cannot see it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const made = await ctx.client.tokens.create({ name: 'other', scope: 'exec', imps: ['web-*'] });

  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });

  await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const claimed = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token: owner.buildToken('work-item'),
        ownerMay: 'keep',
        isHidden: false,
        refusal: buildRefused('MOVING', 'Held by another operation.', { retryAfterS: 30 }),
      }),
    );

    invariant(!isRefused(claimed));
  });

  const headers = { authorization: `Bearer ${made.secret}` };

  const reply = await tryExecSocket(ctx.port, '', 'dev', headers);

  expect(JSON.parse(reply)).toStrictEqual({
    type: 'error',
    code: 'NOT_FOUND',
    message: 'imp dev not found',
    data: { kind: 'imp', name: 'dev' },
  });
});

test('it hides a parked imp from a token that cannot see it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev', start: false });
  const made = await ctx.client.tokens.create({ name: 'other', scope: 'exec', imps: ['web-*'] });

  await seedOperation(ctx.db, {
    kind: 'sample.task',
    targetId: imp.id,
    state: 'queued',
    params: {},
    nowMs: ctx.now(),
  });

  await ctx.restartImpd();

  const port = new URL(ctx.url).port;

  const headers = { authorization: `Bearer ${made.secret}` };

  const reply = await tryExecSocket(port, '', 'dev', headers);

  expect(JSON.parse(reply)).toStrictEqual({
    type: 'error',
    code: 'NOT_FOUND',
    message: 'imp dev not found',
    data: { kind: 'imp', name: 'dev' },
  });
});

test('it gives file RPCs for an absent imp the same refusal as a hidden one', async () => {
  const ctx = await setupTest();

  const rpc = await Promise.allSettled([
    ctx.client.files.write({ name: 'dev', path: 'note', content: 'hello' }),
    ctx.client.files.remove({ name: 'dev', path: 'note' }),
  ]);

  const refusal = {
    status: 'rejected',
    reason: { code: 'NOT_FOUND', message: 'imp dev not found', data: { kind: 'imp', name: 'dev' } },
  };

  expect(rpc).toMatchObject([refusal, refusal]);
});

test.each([
  {
    visibility: 'visible',
    isHidden: false,
    refusal: () => ({
      code: 'MOVING',
      message: 'Held by another operation.',
      data: { retryAfterS: 30 },
    }),
  },
  {
    visibility: 'hidden',
    isHidden: true,
    refusal: (id: string) => ({
      code: 'NOT_FOUND',
      message: `imp ${id} not found`,
      data: { kind: 'imp', name: id },
    }),
  },
])('it refuses queued Commands requests when a $visibility claim lands', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.files.write({ name: imp.id, path: 'note', content: 'before' });

  const exec = mock(() => ({ code: 0 }));

  ctx.guest.exec = exec;

  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const turn = ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    entered.resolve();

    await release.promise;

    const claim = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token: owner.buildToken('work-item'),
        ownerMay: 'keep',
        isHidden: row.isHidden,
        refusal: buildRefused('MOVING', 'Held by another operation.', { retryAfterS: 30 }),
      }),
    );

    invariant(!isRefused(claim));
  });

  await entered.promise;

  const socket = tryExecSocket(ctx.port, '', imp.id, { authorization: 'Bearer root-token' });

  const rpc = Promise.allSettled([
    ctx.client.files.write({ name: imp.id, path: 'note', content: 'after' }),
    ctx.client.files.remove({ name: imp.id, path: 'note' }),
  ]);

  try {
    await waitFor(() => {
      expect(ctx.imps.countTurnQueue(imp.id)).toBe(4);
    });
  } finally {
    release.resolve();

    await turn;
  }

  const refusal = row.refusal(imp.id);

  const reply = await socket;
  const result = await rpc;

  expect(JSON.parse(reply)).toStrictEqual({ type: 'error', ...refusal });

  expect(result).toMatchObject([
    { status: 'rejected', reason: refusal },
    { status: 'rejected', reason: refusal },
  ]);

  expect(exec).not.toHaveBeenCalled();
  expect(new TextDecoder().decode(ctx.findGuestFile(imp.id, 'note'))).toBe('before');
  expect(ctx.imps.tracker.count(imp.id, 'exec')).toBe(0);
});

test.each([
  ['prod', 'exec', 'NOT_FOUND', 'imp prod not found'],
  ['ghost', 'exec', 'NOT_FOUND', 'imp ghost not found'],
  ['dev-a', 'read', 'FORBIDDEN', 'token agent has scope read; this needs exec'],
] as const)(
  'it refuses a exec socket into %s on a %s token outside its grant',
  async (name, scope, code, message) => {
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
      code,
      message,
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

  expect(JSON.parse(reply)).toStrictEqual({ type: 'started', pid: expect.toBePositive() });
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

  expect(JSON.parse(reply)).toStrictEqual({ type: 'started', pid: expect.toBePositive() });
});

test('it redeems an exec ticket issued by an imp ID with the imp’s project and name', async () => {
  const ctx = await setupTest();

  const seeded = await seedProjectImp(
    { db: ctx.impd.db, impd: ctx.impd, createTestImage: ctx.createTestImage },
    { name: 'pr-142', project: 'shop', isRunning: true },
  );

  const issued = await ctx.client.exec.ticket({ name: seeded.id });
  const reply = await tryExecSocket(ctx.port, `ticket=${issued.ticket}`, 'shop/pr-142');

  expect(JSON.parse(reply)).toStrictEqual({ type: 'started', pid: expect.toBePositive() });
});

test('it issues an exec ticket only for the imp in the caller’s project', async () => {
  const ctx = await setupTest();

  await seedProjectImp({ db: ctx.db }, { name: 'pr-142', project: 'shop' });
  await seedProjectImp({ db: ctx.db }, { name: 'pr-142' });

  const made = await ctx.client.tokens.create({
    name: 'ci',
    grants: [{ scope: 'exec', on: { projects: ['shop'] } }],
  });

  const caller = ctx.buildClient(made.secret);

  const issued = await caller.exec.ticket({ name: 'shop/pr-142' });

  expect(issued).toMatchObject({ ticket: expect.any(String) });

  await expect(caller.exec.ticket({ name: 'pr-142' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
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

test('it names the start after a stop, then the boot before it, to a client whose session is gone', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const exec = await ctx.execClient.openExec('dev', ['sh'], { tty: true, session: 'main' });
  const started = await exec.started;

  invariant(started.output.continuity === 'offsets');

  const anotherBoot: unknown = expect.not.stringContaining(started.output.bootId);

  await ctx.client.imps.stop({ name: 'dev' });
  await ctx.client.imps.start({ name: 'dev' });

  const attach = await ctx.execClient.openAttach('dev', 'main');

  await expect(attach.started).rejects.toMatchObject({
    code: 'NO_SESSION',
    data: {
      bootId: anotherBoot,
      coldBoots: [{ cause: 'start' }, { bootId: started.output.bootId, cause: 'start' }],
    },
  });
});

test('it names a restore, then the boot before it, to a client whose session is gone', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const exec = await ctx.execClient.openExec('dev', ['sh'], { tty: true, session: 'main' });
  const started = await exec.started;

  invariant(started.output.continuity === 'offsets');

  const anotherBoot: unknown = expect.not.stringContaining(started.output.bootId);

  await ctx.client.checkpoints.create({ name: 'dev', label: 'before' });
  await ctx.client.checkpoints.restore({ name: 'dev', checkpoint: 'before' });

  const attach = await ctx.execClient.openAttach('dev', 'main');

  await expect(attach.started).rejects.toMatchObject({
    code: 'NO_SESSION',
    data: {
      bootId: anotherBoot,
      coldBoots: [{ cause: 'restore' }, { bootId: started.output.bootId, cause: 'start' }],
    },
  });
});

test('it names a recovery from a crash, then the boot before it, to a client whose session is gone', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const exec = await ctx.execClient.openExec('dev', ['sh'], { tty: true, session: 'main' });
  const started = await exec.started;

  invariant(started.output.continuity === 'offsets');

  const anotherBoot: unknown = expect.not.stringContaining(started.output.bootId);

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp !== undefined);

  ctx.fake.alive.delete(getStubPid(ctx.fake, imp));

  // a read of the imp is what finds its VM gone
  await ctx.client.imps.get({ name: 'dev' });

  const attach = await ctx.execClient.openAttach('dev', 'main');

  await expect(attach.started).rejects.toMatchObject({
    code: 'NO_SESSION',
    data: {
      bootId: anotherBoot,
      coldBoots: [{ cause: 'recovery' }, { bootId: started.output.bootId, cause: 'start' }],
    },
  });
});

test('it refuses an attach that may not wake a stopped imp, and boots nothing', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const exec = await ctx.execClient.openExec('dev', ['sh'], { tty: true, session: 'main' });
  const started = await exec.started;

  invariant(started.output.continuity === 'offsets');

  await ctx.client.imps.stop({ name: 'dev' });

  const attach = await ctx.execClient.openAttach('dev', 'main', { wake: false });

  await expect(attach.started).rejects.toMatchObject({
    code: 'INVALID_STATE',
    data: { state: 'stopped', coldBoots: [{ bootId: started.output.bootId, cause: 'start' }] },
  });

  expect(ctx.fake.boots).toHaveLength(1);
});

test('it closes an idle exec socket with 1012 when the API disconnects sockets', async () => {
  const ctx = await setupTest();

  const socket = new WebSocket(`ws://127.0.0.1:${ctx.port}/exec`, {
    headers: { authorization: 'Bearer root-token' },
  });

  onTestFinished(() => {
    socket.close();
  });

  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<CloseEvent>();

  socket.addEventListener('open', () => {
    opened.resolve();
  });

  socket.addEventListener('close', closed.resolve);

  await opened.promise;

  ctx.impd.api.closeExecSessions();

  const event = await closed.promise;

  expect(event.code).toBe(1012);
});

test('it refuses the socket of an exec ticket for another imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'other' });
  await createReadyImp(ctx.client, { name: 'dev' });

  const issued = await ctx.client.exec.ticket({ name: 'other' });
  const reply = await tryExecSocket(ctx.port, `ticket=${issued.ticket}`);

  expect(JSON.parse(reply)).toMatchObject({ type: 'error', code: 'FORBIDDEN' });
});

test('it refuses an exec ticket used once', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const issued = await ctx.client.exec.ticket({ name: 'dev' });
  const first = await tryExecSocket(ctx.port, `ticket=${issued.ticket}`);
  const reused = await tryExecSocket(ctx.port, `ticket=${issued.ticket}`);

  expect(JSON.parse(first)).toMatchObject({ type: 'started' });
  expect(reused).toBe('rejected');
});

test('it audits an exec on a ticket the token asked for as the token', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const issued = await ctx.client.exec.ticket({ name: 'dev' });

  await tryExecSocket(ctx.port, `ticket=${issued.ticket}`);

  const actors = await waitFor(async () => {
    const rows = await listApiCalls(ctx.db, { kind: 'name', project: null, name: 'dev' }, 10, null);

    const execs = rows.filter((row) => row.procedure === 'exec');

    expect(execs).not.toBeEmpty();

    return execs.map((row) => row.actor);
  });

  expect(actors).toStrictEqual(['token']);
});

test('it stores one audit row for an open and one for a refused open, with no part of the command line', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const headers = { authorization: 'Bearer root-token' };

  const start = {
    type: 'start',
    argv: ['private-program', 'private-argument'],
    env: { SECRET: 'private-variable' },
    cwd: '/private-folder',
    tty: false,
  };

  await tryImpdSocket(ctx.port, '/exec', '', { headers, frame: { ...start, name: 'dev' } });
  await tryImpdSocket(ctx.port, '/exec', '', { headers, frame: { ...start, name: 'nope' } });

  const rows = await waitFor(async () => {
    const stored = await ctx.db.selectFrom('api_audit').selectAll().execute();

    const execs = stored.filter((row) => row.procedure === 'exec');

    expect(execs.length).toBeGreaterThanOrEqual(2);

    return execs;
  });

  expect(rows.map((row) => [row.imp_name, row.outcome])).toIncludeSameMembers([
    ['dev', 'ok'],
    ['nope', 'NOT_FOUND'],
  ]);

  expect(JSON.stringify(rows)).not.toContain('private-');
});

test('it refuses an expired exec ticket', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const issued = await ctx.client.exec.ticket({ name: 'dev' });

  ctx.advance(30_000);

  const expired = await tryExecSocket(ctx.port, `ticket=${issued.ticket}`);

  expect(expired).toBe('rejected');
});

test('it refuses an exec ticket for an imp that does not exist', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.exec.ticket({ name: 'nope' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('it audits an exec ticket that it refuses up front, and none that it gives', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.exec.ticket({ name: 'dev' });

  await expect(ctx.client.exec.ticket({ name: 'nope' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });

  await ctx.client.imps.stop({ name: 'dev' });

  const rows = await waitFor(async () => {
    const calls = await listApiCalls(ctx.db, null, 100, null);

    // the stop came last, so its row means that the rows before it are in
    expect(calls.map((call) => call.procedure)).toContain('imps.stop');

    return calls;
  });

  const tickets = rows.filter((row) => row.procedure === 'exec.ticket');

  expect(tickets.map((row) => row.outcome)).toStrictEqual(['NOT_FOUND']);
});

test('it audits an exec ticket that it refuses because the token went during the call', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  const token = await ctx.db
    .selectFrom('tokens')
    .select('id')
    .where('name', '=', 'ci')
    .executeTakeFirstOrThrow();

  const storage = await openStandaloneAccessTables(ctx.db);

  // the first read is the access check before the handler, which still lets the caller in
  const removed = buildRemovedAfterAccessPrincipal(
    buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] }),
    () => removeTokenRecord(storage, token.id),
    { afterReads: 1 },
  );

  await expect(ctx.askTicketAs(removed)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const outcomes = await ctx.readTicketOutcomes();

  expect(outcomes).toStrictEqual(['UNAUTHORIZED']);
});

test('it audits an exec ticket that it refuses because the credential expired during the call', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  // the first read is the access check before the handler, which still lets the caller in
  const expiring = buildRemovedAfterAccessPrincipal(
    buildMockPrincipal({ revokedBy: [], expiresAt: ctx.now() + 30_000 }),
    () => {
      ctx.advance(30_000);

      return Promise.resolve();
    },
    { afterReads: 1 },
  );

  await expect(ctx.askTicketAs(expiring)).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const outcomes = await ctx.readTicketOutcomes();

  expect(outcomes).toStrictEqual(['FORBIDDEN']);
});

test('it refuses exec tickets and file calls on an image builder', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'imp-build-x', image: 'base', kind: 'builder' });

  const outcomes = await Promise.allSettled([
    ctx.client.exec.ticket({ name: 'imp-build-x' }),
    ctx.client.files.write({ name: 'imp-build-x', path: 'note', content: 'text' }),
    ctx.client.files.remove({ name: 'imp-build-x', path: 'note' }),
  ]);

  const refusal = {
    status: 'rejected',
    reason: { code: 'NOT_FOUND', message: 'imp imp-build-x not found' },
  };

  expect(outcomes).toMatchObject([refusal, refusal, refusal]);
});

test('it refuses an exec ticket to a read token', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  const made = await ctx.client.tokens.create({ name: 'reader', scope: 'read' });

  const reader = ctx.buildClient(made.secret);

  await expect(reader.exec.ticket({ name: 'dev-a' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('it refuses an exec ticket to an exec token for dev-* on another imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'prod' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'exec', imps: ['dev-*'] });

  const dev = ctx.buildClient(made.secret);

  await expect(dev.exec.ticket({ name: 'prod' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('it opens nothing for a ticket once its token is removed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const made = await ctx.client.tokens.create({ name: 'ci', scope: 'exec' });

  const ci = ctx.buildClient(made.secret);

  const issued = await ci.exec.ticket({ name: 'dev' });

  await ctx.client.tokens.remove({ name: 'ci' });

  const outcome = await tryExecSocket(ctx.port, `ticket=${issued.ticket}`);

  expect(outcome).toBe('rejected');
});

test('it opens nothing for a ticket once the dashboard session that asked for it expires', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const sendFromDashboard = (path: string, input: unknown, cookie: string) =>
    ctx.impd.api.app.handle(
      new Request(`http://imp:7070${path}`, {
        method: 'POST',
        headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', cookie },
        body: JSON.stringify({ json: input }),
      }),
    );

  const login = await sendFromDashboard('/rpc/auth/login', { token: 'root-token' }, '');

  const [cookie = ''] = (login.headers.get('set-cookie') ?? '').split(';');

  // a dashboard session lasts 30 days, and a ticket 30 seconds
  ctx.advance(30 * 24 * 60 * 60 * 1000 - 10_000);

  const issued = await sendFromDashboard('/rpc/exec/ticket', { name: 'dev' }, cookie);
  const body: unknown = await issued.json();

  const answer = z.object({ json: z.object({ ticket: z.string() }) }).parse(body);

  ctx.advance(15_000);

  const outcome = await tryExecSocket(ctx.port, `ticket=${answer.json.ticket}`);

  expect(outcome).toBe('rejected');
});

test('it refuses a ticket on /tunnel', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const issued = await ctx.client.exec.ticket({ name: 'dev' });

  const reply = await tryImpdSocket(ctx.port, '/tunnel', `ticket=${issued.ticket}`, {
    headers: {},
  });

  expect(reply).toBe('rejected');
});

test('#tryExecSocket sends a start for the name and returns the first message', async () => {
  const ctx = await setupTest();

  const reply = await tryExecSocket(ctx.port, '', 'dev-a', {
    authorization: 'Bearer root-token',
  });

  expect(reply).toBe(
    '{"type":"error","code":"NOT_FOUND","message":"imp dev-a not found","data":{"kind":"imp","name":"dev-a"}}',
  );
});

test('#tryExecSocket starts dev when no name is given', async () => {
  const ctx = await setupTest();

  const reply = await tryExecSocket(ctx.port, '', undefined, {
    authorization: 'Bearer root-token',
  });

  expect(reply).toBe(
    '{"type":"error","code":"NOT_FOUND","message":"imp dev not found","data":{"kind":"imp","name":"dev"}}',
  );
});

test('#tryExecSocket opens /exec with the query', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });
  await createReadyImp(ctx.client, { name: 'other' });

  const issued = await ctx.client.exec.ticket({ name: 'dev' });
  const reply = await tryExecSocket(ctx.port, `ticket=${issued.ticket}`, 'other');

  expect(reply).toBe(
    '{"type":"error","code":"FORBIDDEN","message":"the exec ticket is for another imp"}',
  );
});

test('#tryExecSocket returns rejected when the upgrade is refused', async () => {
  const ctx = await setupTest();
  const reply = await tryExecSocket(ctx.port, '');

  expect(reply).toBe('rejected');
});

test('#tryExecSocket returns closed when the server closes without a message', async () => {
  const gate = buildQueryGate('imps');

  const ctx = await setupTest({ wrapDatabase: gate.wrap });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const made = await ctx.client.tokens.create({ name: 'agent', scope: 'exec', imps: ['dev'] });

  gate.arm();

  const trying = tryExecSocket(ctx.port, '', 'dev', { authorization: `Bearer ${made.secret}` });

  await gate.reached;

  await ctx.client.tokens.remove({ name: 'agent' });

  const reply = await trying;

  expect(reply).toBe('closed');
});

test('#tryExecSocket starts true without a terminal', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const guest = await startTestGuest(buildTestVmPaths(ctx.dataDir, record.id).vsockSocket, {
    stack: ctx.stack,
  });

  await tryExecSocket(ctx.port, '', 'dev', { authorization: 'Bearer root-token' });

  expect(guest.received.map((frame) => decodeJsonPayload(frame))).toStrictEqual([
    { op: 'exec', argv: ['true'], tty: false },
  ]);
});
