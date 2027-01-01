import { expect, mock, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import type { TestExec, TestExecHandler } from '@impz/testing';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { tryImpdSocket } from '../../test-utils/surface/try-impd-socket';
import { openForClient } from './open-for-client';
import type { CommandDeps } from './types';

async function setupTest(options: Pick<TestImpdOptions, 'env'> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const runs: TestExec[] = [];

  // a test sets what each program does
  const guest: { exec: TestExecHandler } = { exec: () => ({ code: 0 }) };

  const harness = await startTestImpd(stack, {
    ...options,
    rootToken: 'root-token',
    guest: {
      exec: (run) => {
        runs.push(run);

        return guest.exec(run);
      },
    },
  });

  await harness.createTestImage('base');

  const port = new URL(harness.url).port;

  return Object.assign(harness, {
    runs,
    guest,

    // the first message that the socket answers to a first message
    sendFirst: async (
      message: Readonly<Record<string, unknown>>,
      credential: { readonly token?: string; readonly ticket?: string } = {},
    ): Promise<unknown> => {
      const token = credential.token ?? 'root-token';
      const isTicket = credential.ticket !== undefined;
      const query = isTicket ? `ticket=${credential.ticket}` : '';

      const reply = await tryImpdSocket(port, '/exec', query, {
        headers: isTicket ? {} : { authorization: `Bearer ${token}` },
        frame: { name: 'dev', ...message },
      });

      return JSON.parse(reply);
    },
    readExecCalls: async (count: number) => {
      const rows = await waitFor(async () => {
        const stored = await harness.db.selectFrom('api_audit').selectAll().execute();

        const opens = stored.filter((row) =>
          ['exec', 'console', 'cp', 'attach', 'exec-agent'].includes(row.procedure),
        );

        expect(opens).toHaveLength(count);

        return opens;
      });

      return rows.map((row) => ({
        procedure: row.procedure,
        actor: row.actor_name,
        impID: row.imp_id,
        imp: row.imp_name,
        outcome: row.outcome,
      }));
    },
    listAgentExecs: async () => {
      const logID = await harness.db.log.readLogID();
      const page = await harness.client.events.list({ after: 0, logID, limit: 1000 });

      return page.events.filter((event) => event.ev === 'AgentExec');
    },
  });
}

test("it opens an exec in a ticket's own imp by the imp's ID", async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'dev', image: 'base' });
  const issued = await ctx.client.exec.ticket({ name: 'dev' });

  const reply = await ctx.sendFirst(
    { type: 'start', name: imp.id, argv: ['true'], tty: false },
    issued,
  );

  expect(reply).toMatchObject({ type: 'started' });
});

test("it attaches to a session in a ticket's own imp", async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await createReadyImp(ctx.client, { name: 'dev', image: 'base' });

  await ctx.sendFirst({ type: 'start', argv: ['sh'], tty: true, session: 'main' });

  const issued = await ctx.client.exec.ticket({ name: 'dev' });
  const reply = await ctx.sendFirst({ type: 'attach', session: 'main' }, issued);

  expect(reply).toMatchObject({ type: 'started' });
});

test("it refuses an attach in an imp other than the ticket's", async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev', image: 'base' });
  await createReadyImp(ctx.client, { name: 'other', image: 'base' });

  const issued = await ctx.client.exec.ticket({ name: 'other' });
  const reply = await ctx.sendFirst({ type: 'attach', session: 'main' }, issued);

  expect(reply).toStrictEqual({
    type: 'error',
    code: 'FORBIDDEN',
    message: 'the exec ticket is for another imp',
  });
});

test("it refuses a tool on a ticket's own imp", async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev', image: 'base' });

  const issued = await ctx.client.exec.ticket({ name: 'dev' });

  const reply = await ctx.sendFirst(
    { type: 'start', tool: 'tar', argv: ['create', '/etc'], tty: false },
    issued,
  );

  expect({ reply, runs: ctx.runs }).toStrictEqual({
    reply: { type: 'error', code: 'FORBIDDEN', message: 'an exec ticket cannot run a tool' },
    runs: [],
  });
});

test("it refuses an exec in the agent on a ticket's own imp", async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev', image: 'base' });

  const issued = await ctx.client.exec.ticket({ name: 'dev' });

  const reply = await ctx.sendFirst(
    { type: 'start', argv: ['sh'], tty: true, outer: true },
    issued,
  );

  expect({ reply, runs: ctx.runs }).toStrictEqual({
    reply: {
      type: 'error',
      code: 'FORBIDDEN',
      message: 'an exec ticket cannot run an exec in the agent',
    },
    runs: [],
  });
});

test('it runs a tool from the system drive as root for a manage token', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev', image: 'base' });

  const made = await ctx.client.tokens.create({ name: 'copier', scope: 'manage', imps: ['dev'] });

  const reply = await ctx.sendFirst(
    { type: 'start', tool: 'tar', argv: ['create', '/srv'], tty: false },
    { token: made.secret },
  );

  expect(reply).toMatchObject({ type: 'started' });

  expect(ctx.runs).toMatchObject([
    { argv: ['/run/imp/sys/imp-agent', 'tar', 'create', '/srv'], user: 'root' },
  ]);
});

test.each([
  { scope: 'read', on: 'dev', code: 'FORBIDDEN' },
  { scope: 'exec', on: 'dev', code: 'FORBIDDEN' },
  { scope: 'manage', on: 'other', code: 'NOT_FOUND' },
] as const)('it answers $code to a tool for a $scope token on the imp $on', async (row) => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev', image: 'base' });

  const made = await ctx.client.tokens.create({ name: 'copier', scope: row.scope, imps: [row.on] });

  const reply = await ctx.sendFirst(
    { type: 'start', tool: 'tar', argv: ['create', '/etc'], tty: false },
    { token: made.secret },
  );

  expect({ reply, runs: ctx.runs }).toMatchObject({
    reply: { type: 'error', code: row.code },
    runs: [],
  });
});

test.each([
  { rights: 'an exec token', scope: 'exec', on: 'all' },
  { rights: 'a manage token limited to some imps', scope: 'manage', on: { names: ['dev'] } },
] as const)('it refuses an exec in the agent for $rights', async (row) => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev', image: 'base' });

  const made = await ctx.client.tokens.create({
    name: 'agent',
    grants: [{ scope: row.scope, on: row.on }],
  });

  const reply = await ctx.sendFirst(
    { type: 'start', argv: ['sh'], tty: true, outer: true },
    { token: made.secret },
  );

  expect({ reply, runs: ctx.runs }).toMatchObject({
    reply: { type: 'error', code: 'FORBIDDEN' },
    runs: [],
  });
});

test.each([
  { call: 'an exec', scope: 'exec', start: { argv: ['true'], tty: false } },
  { call: 'a tool', scope: 'manage', start: { tool: 'tar', argv: ['create', 'x'], tty: false } },
] as const)('it hides an imp in a project from $call on a name-only grant', async (row) => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'dev-a', project: 'web', isRunning: true });

  const made = await ctx.client.tokens.create({
    name: 'worker',
    scope: row.scope,
    imps: ['dev-*'],
  });

  const reply = await ctx.sendFirst(
    { type: 'start', name: 'web/dev-a', ...row.start },
    { token: made.secret },
  );

  expect(reply).toStrictEqual({
    type: 'error',
    code: 'NOT_FOUND',
    message: 'imp web/dev-a not found',
    data: { kind: 'imp', name: 'web/dev-a' },
  });
});

test.each([
  { call: 'an exec', first: { type: 'start', argv: ['true'], tty: false } },
  { call: 'an attach', first: { type: 'attach', session: 'main' } },
])('it names only the imps the caller may manage when $call finds no RAM', async (row) => {
  const ctx = await setupTest({
    env: { IMP_RAM_BUDGET_MIB: '800', IMP_DEFAULT_MEMORY_MIB: '512' },
  });

  await createReadyImp(ctx.client, { name: 'dev-a', image: 'base' });

  await ctx.client.imps.sleep({ name: 'dev-a' });

  const seen = await createReadyImp(ctx.client, { name: 'dev-b', image: 'base' });
  const unseen = await createReadyImp(ctx.client, { name: 'prod', image: 'base' });

  onTestFinished(ctx.imps.tracker.open(seen.id, 'exec'));
  onTestFinished(ctx.imps.tracker.open(unseen.id, 'exec'));

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });
  const reply = await ctx.sendFirst({ ...row.first, name: 'dev-a' }, { token: made.secret });

  expect(reply).toMatchObject({
    type: 'error',
    code: 'RAM_BUDGET_EXCEEDED',
    data: {
      protected: [{ name: 'dev-b', ramMib: 300, leased: false, busy: true }],
      protectedHidden: 1,
    },
  });
});

test.each([
  {
    procedure: 'exec',
    first: { type: 'start', argv: ['ls'], tty: false },
    outcome: 'ok',
  },
  {
    procedure: 'console',
    first: { type: 'start', argv: ['bash'], tty: true },
    outcome: 'ok',
  },
  {
    procedure: 'cp',
    first: { type: 'start', tool: 'tar', argv: ['create', '/srv'], tty: false },
    outcome: 'ok',
  },
  {
    procedure: 'exec-agent',
    first: { type: 'start', argv: ['sh'], tty: true, outer: true },
    outcome: 'ok',
  },
  {
    procedure: 'attach',
    first: { type: 'attach', session: 'gone' },
    outcome: 'NO_SESSION',
  },
])('it writes one audit row named $procedure with the outcome $outcome', async (row) => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'dev', image: 'base' });

  await ctx.sendFirst(row.first);

  const calls = await ctx.readExecCalls(1);

  expect(calls).toStrictEqual([
    {
      procedure: row.procedure,
      actor: expect.toBeString(),
      impID: imp.id,
      imp: 'dev',
      outcome: row.outcome,
    },
  ]);
});

test('it publishes an exec in the agent once the agent took it, naming only the command', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'dev', image: 'base' });

  await ctx.sendFirst({
    type: 'start',
    argv: ['sh', '-c', 'secret args'],
    tty: true,
    outer: true,
  });

  const events = await waitFor(async () => {
    const found = await ctx.listAgentExecs();

    expect(found).toHaveLength(1);

    return found;
  });

  expect(events).toMatchObject([
    { impID: imp.id, name: 'dev', actor: 'token', tty: true, command: 'sh' },
  ]);

  expect(JSON.stringify(events)).not.toContain('secret args');
});

test('it publishes an exec in the agent under the plain name of the imp, whatever the caller called it by', async () => {
  const ctx = await setupTest();
  const imp = await seedProjectImp(ctx, { name: 'pr-52', project: 'forge', isRunning: true });

  await ctx.sendFirst({
    type: 'start',
    name: 'forge/pr-52',
    argv: ['sh'],
    tty: true,
    outer: true,
  });

  await waitFor(async () => {
    const events = await ctx.listAgentExecs();

    expect(events).toMatchObject([{ impID: imp.id, name: 'pr-52' }]);
  });
});

test('it publishes nothing for an exec in the agent that the agent refused', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.15.0';

  await createReadyImp(ctx.client, { name: 'dev', image: 'base' });

  const reply = await ctx.sendFirst({ type: 'start', argv: ['sh'], tty: true, outer: true });

  expect(reply).toMatchObject({ type: 'error', code: 'AGENT_OUTDATED' });

  await ctx.readExecCalls(1);

  const events = await ctx.listAgentExecs();

  expect(events).toStrictEqual([]);
});

test.each([
  { call: 'a plain exec', first: { type: 'start', argv: ['ls'], tty: false } },
  {
    call: 'a copy',
    first: { type: 'start', tool: 'tar', argv: ['create', '/srv/app'], tty: false },
  },
  { call: 'an attach', first: { type: 'attach', session: 'main' } },
])('it publishes nothing for $call', async (row) => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await createReadyImp(ctx.client, { name: 'dev', image: 'base' });

  await ctx.sendFirst({ type: 'start', argv: ['sh'], tty: true, session: 'main' });

  const reply = await ctx.sendFirst(row.first);

  await ctx.readExecCalls(2);

  const events = await ctx.listAgentExecs();

  expect({ reply, events }).toMatchObject({ reply: { type: 'started' }, events: [] });
});

test('it records an exec whose read of the name fails, and opens nothing', async () => {
  const failure = new Error('database is locked');

  const calls: Parameters<CommandDeps['access']['recordCall']>[0][] = [];
  const openProgram = mock();

  const caller = {
    principal: buildMockPrincipal(),
    ended: new AbortController().signal,
  };

  const opening = openForClient(
    {
      readImp: () => Promise.reject(failure),
      access: {
        checkImp: () => () => Promise.resolve(null),
        checkHost: () => () => Promise.resolve(null),
        recordCall: (call) => {
          calls.push(call);
        },
      },
      checkStoredImp: () => Promise.resolve(null),
      openProgram,
      recordAgentExec: () => {},
      nowMs: () => 5,
    },
    { caller, impID: null },
    {
      name: 'dev',
      start: { kind: 'program', request: { argv: ['ls'], tty: false } },
      wakes: true,
      needsSetUp: false,
      signal: new AbortController().signal,
    },
  );

  await expect(opening).rejects.toBe(failure);

  expect({ calls, opens: openProgram.mock.calls }).toStrictEqual({
    calls: [
      {
        procedure: 'exec',
        caller,
        reference: 'dev',
        imp: null,
        startedAtMs: 5,
        refusedWith: 'INTERNAL_SERVER_ERROR',
      },
    ],
    opens: [],
  });
});
