import { expect, mock, onTestFinished, test } from 'bun:test';
import type { Socket } from 'node:net';
import { FRAME_TYPES, StartedSchema, encodeMessageFrame } from '@impz/agent-protocol';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { toSettledResult, toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { buildVmId } from '../../core/drivers/vm/vm-handle';
import { readImpById } from '../../core/rows/list-imps';
import { commitImpFact } from '../../core/state/write-imp-fact';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import type { Imp } from '../../core/write-imp/imp';
import { buildMockCoreImp } from '../../test-utils/core/build-mock-core-imp';
import { requireAnswer } from '../../test-utils/core/require-answer';
import { waitForOutcome } from '../../test-utils/core/wait-for-outcome';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { seedGrant } from '../../test-utils/services/seed-grant';
import { buildStubAgentExecStream } from '../../test-utils/vm/build-stub-agent-exec-stream';
import { buildStubDial } from '../../test-utils/vm/build-stub-dial';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { startHoldingVsock } from '../../test-utils/vm/start-holding-vsock';
import { createPrograms } from './create-programs';
import type { ProgramGuests } from './types';

type ProgramOpens = Awaited<ReturnType<typeof startTestImpd>>['imps'];

async function setupTest(options: Pick<TestImpdOptions, 'installBundle'> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, options);

  return Object.assign(harness, { stack });
}

test.each([
  [
    'exec with required setup',
    (imps: ProgramOpens) =>
      imps.openExec('reed', { argv: ['true'], tty: false, require: ['broker'] }),
  ],
  [
    'attach without wake',
    (imps: ProgramOpens) => imps.openAttach('reed', { session: 'main', wake: false }),
  ],
] as const)('it refuses %s through Programs while a claim holds the imp', async (_label, open) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'reed' });

  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const written = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token: owner.buildToken('work-item'),
        ownerMay: 'keep',
        isHidden: false,
        refusal: buildRefused('MOVING', 'Held by another operation.'),
      }),
    );

    invariant(!isRefused(written));
  });

  await expect(open(ctx.imps)).rejects.toMatchObject({
    code: 'MOVING',
    message: 'Held by another operation.',
  });

  expect({ execs: agent.readExecs(), uses: ctx.imps.tracker.count(imp.id, 'exec') }).toStrictEqual({
    execs: [],
    uses: 0,
  });
});

test('it answers NOT_FOUND for an imp that is hidden between the open of its guest and the set-up', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'reed' });

  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });
  const gate = Promise.withResolvers<void>();
  const turn = ctx.imps.withImpId(imp.id, () => gate.promise);
  const opening = ctx.imps.openExec('reed', { argv: ['true'], tty: false, require: ['broker'] });

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
  });

  const hiding = ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const claimed = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token: owner.buildToken('work-item'),
        ownerMay: 'keep',
        isHidden: true,
        refusal: buildRefused('MOVING', 'Held by another operation.'),
      }),
    );

    invariant(!isRefused(claimed));
  });

  gate.resolve();

  await expect(opening).rejects.toMatchObject({ code: 'NOT_FOUND' });

  await Promise.all([turn, hiding]);
});

test('it counts an exec before its wake and drops it when the wake fails', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ id: imp.id, by: 'impd' });

  const gate = ctx.fake.hold('boot');

  ctx.fake.queue('boot', 'fail');

  const exec = ctx.imps.openExec('dev', { argv: ['true'], tty: false });

  await gate.reached;

  const during = ctx.imps.tracker.count(imp.id, 'exec');

  gate.release();

  await expect(exec).rejects.toThrow('boot failed');

  expect(during).toBe(1);
  expect(ctx.imps.tracker.count(imp.id)).toBe(0);
});

test('it releases an exec use when the agent closes before the caller reads output', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const started = Promise.withResolvers<Socket>();

  await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
      started.resolve(socket);
    },
    { stack: ctx.stack },
  );

  const stream = await ctx.imps.openExec(imp.name, { argv: ['true'], tty: false });

  onTestFinished(stream.close);

  const socket = await started.promise;

  socket.end();

  await waitFor(
    () => {
      expect(ctx.imps.tracker.count(imp.id, 'exec')).toBe(0);
    },
    { timeoutMs: 1000 },
  );
});

test('it closes an open exec when its caller disconnects', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const closed: { value: boolean } = { value: false };

  await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket) => {
      socket.once('close', () => {
        closed.value = true;
      });

      socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
    },
    { stack: ctx.stack },
  );

  const controller = new AbortController();

  const stream = await ctx.imps.openExec(
    imp.name,
    { argv: ['true'], tty: false },
    { signal: controller.signal },
  );

  onTestFinished(stream.close);

  controller.abort();

  await waitFor(
    () => {
      expect({ closed: closed.value, count: ctx.imps.tracker.count(imp.id, 'exec') }).toStrictEqual(
        {
          closed: true,
          count: 0,
        },
      );
    },
    { timeoutMs: 1000 },
  );
});

test('it opens a second program while the first program still has a use', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  const first = await ctx.imps.openExec(imp.name, { argv: ['first'], tty: false });

  onTestFinished(first.close);

  const second = await ctx.imps.openExec(imp.name, { argv: ['second'], tty: false });

  onTestFinished(second.close);

  expect({
    starts: agent.readExecs().map((request) => request.argv),
    uses: ctx.imps.tracker.count(imp.id, 'exec'),
  }).toStrictEqual({ starts: [['first'], ['second']], uses: 2 });
});

test('it starts nothing and leaves the imp asleep when an attach has wake disabled', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.sleepImp({ id: imp.id, by: 'impd' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  await expect(
    ctx.imps.openAttach(imp.name, { session: 'main', wake: false }),
  ).rejects.toMatchObject({ code: 'INVALID_STATE', data: { state: 'sleeping' } });

  const record = await ctx.impd.tableCore.imps.readImp(toTagged<ImpID>(imp.id));

  expect({
    state: record?.state,
    run: agent.readSession('main'),
    uses: ctx.imps.tracker.count(imp.id, 'exec'),
  }).toStrictEqual({ state: 'sleeping', run: undefined, uses: 0 });
});

test('it refuses the exec when the CA bundle step fails', async () => {
  const ctx = await setupTest({ installBundle: () => Promise.reject(new Error('no /bin/sh')) });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, 'dev', 'gh');

  await expect(
    ctx.imps.openExec('dev', { argv: ['true'], tty: false, require: ['broker'] }),
  ).rejects.toMatchObject({
    code: 'BROKER_NOT_READY',
    message: "this imp's certificate could not be installed: no /bin/sh; run the command again",
  });

  expect(agent.readExecs()).toBeEmpty();
});

test('it logs one CA warning and keeps the requested environment for an optional setup failure', async () => {
  const ctx = await setupTest({ installBundle: () => Promise.reject(new Error('no /bin/sh')) });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, imp.name, 'gh');

  const logs = captureImpdLogs();

  const stream = await ctx.imps.openExec(imp.name, {
    argv: ['true'],
    tty: false,
    env: ['KEEP=yes'],
  });

  onTestFinished(stream.close);

  expect({ logs, env: agent.readExecs().at(0)?.env }).toStrictEqual({
    logs: [
      'WARNING impd.imps imp=dev broker CA not installed, so programs get no broker variables until it is: no /bin/sh',
    ],
    env: ['KEEP=yes'],
  });
});

test('it tries the CA bundle step again at the next exec after one failed', async () => {
  const install = { fail: true };

  const ctx = await setupTest({
    installBundle: () =>
      install.fail ? Promise.reject(new Error('no /bin/sh')) : Promise.resolve(),
  });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, 'dev', 'gh');

  await expect(
    ctx.imps.openExec('dev', { argv: ['true'], tty: false, require: ['broker'] }),
  ).rejects.toMatchObject({
    code: 'BROKER_NOT_READY',
    message: "this imp's certificate could not be installed: no /bin/sh; run the command again",
  });

  install.fail = false;

  const stream = await ctx.imps.openExec('dev', {
    argv: ['true'],
    tty: false,
    require: ['broker'],
  });

  stream.close();

  expect(agent.readExecs()).toHaveLength(1);

  expect(agent.readExecs()[0]?.env).toContain(
    `HTTPS_PROXY=http://10.66.0.1:${String(ctx.config.brokerPort)}`,
  );
});

test('it runs the CA bundle step before the first exec of a boot, with the broker variables', async () => {
  const sentAtInstall: number[] = [];
  const agentRef: { readExecs: () => readonly unknown[] } = { readExecs: () => [] };

  const ctx = await setupTest({
    installBundle: () => {
      sentAtInstall.push(agentRef.readExecs().length);

      return Promise.resolve();
    },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  agentRef.readExecs = agent.readExecs;

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, 'dev', 'gh');

  const stream = await ctx.imps.openExec('dev', {
    argv: ['true'],
    tty: false,
    require: ['broker'],
  });

  stream.close();

  const env = agent.readExecs()[0]?.env;

  expect(sentAtInstall).toStrictEqual([0]);
  expect(agent.readExecs()).toHaveLength(1);
  expect(env).toContain(`HTTPS_PROXY=http://10.66.0.1:${String(ctx.config.brokerPort)}`);
  expect(env).toContain('SSL_CERT_FILE=/etc/imp/broker-ca.pem');
});

test('it runs the CA bundle step again after a reboot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, 'dev', 'gh');

  const first = await ctx.imps.openExec('dev', { argv: ['true'], tty: false, require: ['broker'] });

  first.close();

  await ctx.imps.withImp({ id: imp.id, by: 'impd' }, async (locked) => {
    const halted = await ctx.imps.haltImp(locked, 'asked');

    await ctx.imps.requireRunningImp(requireAnswer(halted));
  });

  const second = await ctx.imps.openExec('dev', {
    argv: ['true'],
    tty: false,
    require: ['broker'],
  });

  second.close();

  expect(ctx.bundleInstalls).toHaveLength(2);
});

test('it runs no lifecycle operation between the CA bundle step and the start', async () => {
  const install = { release: () => {}, reached: () => {} };

  const reached = new Promise<void>((resolve) => {
    install.reached = resolve;
  });

  const ctx = await setupTest({
    installBundle: () =>
      new Promise<void>((resolve) => {
        install.release = resolve;

        install.reached();
      }),
  });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, 'dev', 'gh');

  const order: string[] = [];

  const exec = (async () => {
    const stream = await ctx.imps.openExec('dev', {
      argv: ['true'],
      tty: false,
      require: ['broker'],
    });

    order.push(`exec started (${String(agent.readExecs().length)} sent)`);
    stream.close();
  })();

  await reached;

  const locked = ctx.imps.withImp({ id: imp.id, by: 'impd' }, () => {
    order.push('lifecycle');

    return Promise.resolve();
  });

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
  });

  const beforeRelease = [...order];

  install.release();

  await Promise.all([exec, locked]);

  expect(beforeRelease).toBeEmpty();
  expect(order).toStrictEqual(['exec started (1 sent)', 'lifecycle']);
});

test('it gives the turn back while a program that needed the set-up still runs', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, 'dev', 'gh');

  const stream = await ctx.imps.openExec('dev', {
    argv: ['true'],
    tty: false,
    require: ['broker'],
  });

  onTestFinished(stream.close);

  const turn = await ctx.imps.tryWithImp(imp.id, () => Promise.resolve('free'));

  expect({ turn, uses: ctx.imps.tracker.count(imp.id, 'exec') }).toStrictEqual({
    turn: { ran: true, value: 'free' },
    uses: 1,
  });
});

test.each([
  { first: 'the program ends', way: 'ended', stream: 'ended' },
  { first: 'its stream fails', way: 'failed', stream: 'failed' },
  { first: 'the caller closes it before the program ends', way: 'closed', stream: 'ended' },
  { first: 'the caller closes it before its stream fails', way: 'closed', stream: 'failed' },
  { first: 'the caller leaves before the program ends', way: 'left', stream: 'ended' },
  { first: 'the caller leaves before its stream fails', way: 'left', stream: 'failed' },
] as const)('it lets a use go once when $first and every other end follows', async (row) => {
  const imp = buildMockCoreImp({ vmID: 'vm-one' });

  const programs = createPrograms({
    readImp: () => Promise.resolve(imp),
    logFailure: () => {},
    withSession: (_key, run) => run(),
  });

  const caller = new AbortController();

  const program = Promise.withResolvers<void>();
  const endUse = mock<() => void>(() => {});

  const opened = await programs.openProgram({
    guests: {
      openGuest: (ask) =>
        Promise.resolve({
          id: ask.id,
          vmID: 'vm-one',
          dial: buildStubDial('reachable'),
          wokeMs: null,
          end: endUse,
        }),
      withImp: (_ask, work) => work('vm-one'),
    },
    ask: { id: imp.id, by: 'impd', signal: caller.signal },
    kind: 'attach',
    session: undefined,
    wakes: true,
    setUp: 'skip',
    env: [],
    open: () => Promise.resolve({ ...buildStubAgentExecStream().stream, ended: program.promise }),
  });

  invariant(!isRefused(opened));

  const ends = {
    ended: program.resolve,
    failed: () => {
      program.reject(new Error('the guest reset the connection'));
    },
    closed: opened.stream.close,
    left: () => {
      caller.abort();
    },
  };

  ends[row.way]();

  await waitFor(() => {
    expect(endUse).toHaveBeenCalledTimes(1);
  });

  ends.closed();
  ends[row.stream]();

  await toSettledResult(program.promise);

  ends.left();

  expect(endUse).toHaveBeenCalledTimes(1);
});

test('it tells of a new session with the guest that runs it when an earlier guest stopped', async () => {
  const first = buildMockCoreImp({ vmID: 'vm-first' });
  const second = buildMockCoreImp({ vmID: 'vm-second' });
  const readImp = mock<() => Promise<Imp | null>>(() => Promise.resolve(second));

  readImp.mockResolvedValueOnce(first);

  const programs = createPrograms({
    readImp,
    logFailure: () => {},
    withSession: (_key, run) => run(),
  });

  programs.addSetUp({
    refusal: 'BROKER_NOT_READY',
    whenNone: 'the imp gets no set-up',
    prepare: (guest) => Promise.resolve({ vmId: guest.vmID, env: [] }),
    startTimer: () => () => {},
  });

  const guests: Record<'opened' | 'told', (string | null)[]> = { opened: [], told: [] };

  programs.onSessionOpened((imp) => {
    guests.told.push(imp.vmID);
  });

  const openGuest = mock<ProgramGuests['openGuest']>((ask) =>
    Promise.resolve({
      id: ask.id,
      vmID: 'vm-second',
      dial: buildStubDial('reachable'),
      wokeMs: null,
      end: () => {},
    }),
  );

  openGuest.mockResolvedValueOnce({
    id: first.id,
    vmID: 'vm-first',
    dial: buildStubDial('reachable'),
    wokeMs: null,
    end: () => {},
  });

  await programs.openProgram({
    guests: {
      openGuest,

      // the first guest stopped between its use and the turn
      withImp: (_ask, work) => work('vm-second'),
    },
    ask: { id: first.id, by: 'impd', signal: new AbortController().signal },
    kind: 'session',
    session: 'main',
    wakes: true,
    setUp: 'required',
    env: [],
    open: (guest) => {
      guests.opened.push(guest.vmID);

      return Promise.resolve({
        ...buildStubAgentExecStream().stream,
        session: 'main',
        created: true,
        ended: new Promise(() => {}),
      });
    },
  });

  expect(guests).toStrictEqual({ opened: ['vm-second'], told: ['vm-second'] });
});

test('it tells of a new session before it writes the record, which may fail', async () => {
  const imp = buildMockCoreImp({ vmID: 'vm-one' });

  const programs = createPrograms({
    readImp: () => Promise.resolve(imp),
    logFailure: () => {},
    withSession: (_key, run) => run(),
  });

  const steps: string[] = [];

  const writeRecord = () => {
    steps.push('write');

    return Promise.reject(new Error('disk full'));
  };

  programs.addSetUp({
    refusal: 'BROKER_NOT_READY',
    whenNone: 'the imp gets no set-up',
    prepare: (guest) => Promise.resolve({ vmId: guest.vmID, env: [] }),
    startTimer: () => () => {},
  });

  programs.onSessionOpened((told) => {
    steps.push(`told of ${told.name}`);
  });

  const opening = programs.openProgram({
    guests: {
      openGuest: (ask) =>
        Promise.resolve({
          id: ask.id,
          vmID: 'vm-one',
          dial: buildStubDial('reachable'),
          wokeMs: null,
          end: () => {},
        }),
      withImp: (_ask, work) => work('vm-one'),
    },
    ask: { id: imp.id, by: 'impd', signal: new AbortController().signal },
    kind: 'session',
    session: 'main',
    wakes: true,
    setUp: 'optional',
    env: [],
    beforeStart: () => Promise.resolve(writeRecord),
    open: () =>
      Promise.resolve({
        ...buildStubAgentExecStream().stream,
        session: 'main',
        created: true,
        ended: new Promise(() => {}),
      }),
  });

  await expect(opening).rejects.toThrow('disk full');

  expect(steps).toStrictEqual([`told of ${imp.name}`, 'write']);
});

test('it boots the imp again and checks again when a stop takes the lock before the exec', async () => {
  const order: string[] = [];

  const ctx = await setupTest({
    installBundle: () => {
      order.push('bundle');

      return Promise.resolve();
    },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, 'dev', 'gh');

  const stopGate = Promise.withResolvers<void>();

  onTestFinished(() => {
    stopGate.resolve();
  });

  const stopping = ctx.imps.withImp({ id: imp.id, by: 'impd' }, async (locked) => {
    await stopGate.promise;

    await ctx.imps.haltImp(locked, 'asked');

    order.push('stopped');
  });

  const opening = ctx.imps.openExec('dev', { argv: ['true'], tty: false, require: ['broker'] });

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
  });

  const bootsBefore = ctx.fake.boots.length;

  stopGate.resolve();

  const stream = await opening;

  stream.close();

  await stopping;

  expect(order).toStrictEqual(['stopped', 'bundle']);
  expect(ctx.fake.boots).toHaveLength(bootsBefore + 1);

  expect(agent.readExecs()[0]?.env).toContain(
    `HTTPS_PROXY=http://10.66.0.1:${String(ctx.config.brokerPort)}`,
  );
});

test('#openExec never sends the start frame when the caller leaves during broker setup', async () => {
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();

  onTestFinished(() => {
    gate.resolve();
  });

  const ctx = await setupTest({
    installBundle: () => {
      reached.resolve();

      return gate.promise;
    },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'paint' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  await ctx.secrets.addSecret({ name: 'repository', kind: 'github', value: 'ghp_EXAMPLE' });

  await seedGrant(ctx, imp.name, 'repository');

  const controller = new AbortController();

  const opening = ctx.imps.openExec(
    imp.name,
    { argv: ['true'], tty: false, require: ['broker'] },
    { signal: controller.signal },
  );

  await reached.promise;

  const cancelled = expect(opening).rejects.toThrow('client ended');

  controller.abort(new Error('client ended'));

  try {
    await waitFor(
      async () => {
        const acquired = await ctx.imps.tryWithImp(imp.id, () => Promise.resolve('free'));

        expect(acquired).toStrictEqual({
          ran: true,
          value: 'free',
        });
      },
      { timeoutMs: 500 },
    );
  } finally {
    gate.resolve();

    await cancelled;
  }

  expect(agent.readExecs()).toBeEmpty();
  expect(ctx.imps.tracker.count(imp.id)).toBe(0);
});

test('it releases the imp turn at the required setup deadline even if the install has not answered', async () => {
  const install = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();

  onTestFinished(() => {
    install.resolve();
  });

  const ctx = await setupTest({
    installBundle: () => {
      ready.resolve();

      return install.promise;
    },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'paint' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  await ctx.secrets.addSecret({ name: 'repository', kind: 'github', value: 'ghp_EXAMPLE' });

  await seedGrant(ctx, imp.name, 'repository');

  const opening = ctx.imps.openExec(imp.name, { argv: ['true'], tty: false, require: ['broker'] });

  await ready.promise;

  ctx.advance(10_000);

  const outcome = await waitForOutcome(opening, 500);

  expect(outcome).toBe('failed');

  await expect(opening).rejects.toMatchObject({
    code: 'BROKER_NOT_READY',
    message: 'the set-up of the guest did not finish within 10000 ms; run the command again',
  });

  await expect(ctx.imps.tryWithImp(imp.id, () => Promise.resolve('free'))).resolves.toStrictEqual({
    ran: true,
    value: 'free',
  });

  expect(agent.readExecs()).toBeEmpty();
});

test('it shares one required open deadline between the guest dial and STARTED', async () => {
  const install = Promise.withResolvers<void>();
  const installing = Promise.withResolvers<void>();

  const controller = new AbortController();

  onTestFinished(() => {
    install.resolve();
    controller.abort(new Error('test ended'));
  });

  const ctx = await setupTest({
    installBundle: () => {
      installing.resolve();

      return install.promise;
    },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'paint' });

  const vsock = await startHoldingVsock(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    connections: 1,
    stack: ctx.stack,
  });

  await ctx.secrets.addSecret({ name: 'repository', kind: 'github', value: 'ghp_EXAMPLE' });

  await seedGrant(ctx, imp.name, 'repository');

  const opening = ctx.imps.openExec(
    imp.name,
    { argv: ['true'], tty: false, require: ['broker'] },
    { signal: controller.signal },
  );

  await installing.promise;

  ctx.advance(9000);
  install.resolve();

  const [socket] = await vsock.connected;

  invariant(socket);

  const sent = Promise.withResolvers<void>();

  socket.once('data', () => {
    sent.resolve();
  });

  ctx.advance(9000);
  socket.write('OK 1\n');

  await sent.promise;

  ctx.advance(1000);

  const outcome = await waitForOutcome(opening, 500);

  expect(outcome).toBe('failed');

  await expect(opening).rejects.toMatchObject({
    code: 'BAD_GATEWAY',
    message: 'paint: exec did not open within 10000 ms after setup',
  });

  await expect(ctx.imps.tryWithImp(imp.id, () => Promise.resolve('free'))).resolves.toStrictEqual({
    ran: true,
    value: 'free',
  });

  expect(ctx.imps.tracker.count(imp.id)).toBe(0);
});

test('it refuses a required program when the VM changes during set-up', async () => {
  const install = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();

  onTestFinished(() => {
    install.resolve();
  });

  const ctx = await setupTest({
    installBundle: () => {
      ready.resolve();

      return install.promise;
    },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'paint' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  const original = await readImpById(ctx.db, imp.id);

  invariant(original);

  await ctx.secrets.addSecret({ name: 'repository', kind: 'github', value: 'ghp_EXAMPLE' });

  await seedGrant(ctx, imp.name, 'repository');

  const opening = ctx.imps.openExec(imp.name, { argv: ['true'], tty: false, require: ['broker'] });

  await ready.promise;

  await commitImpFact(ctx.db, original, {
    kind: 'running',
    how: 'booted',
    vmID: buildVmId(),
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.18.1',
    identityReset: false,
    detail: {},
  });

  install.resolve();

  await expect(opening).rejects.toMatchObject({
    code: 'BROKER_NOT_READY',
    message: 'the imp booted again after the set-up of its guest; run the command again',
  });

  expect({ starts: agent.readExecs(), uses: ctx.imps.tracker.count(imp.id) }).toStrictEqual({
    starts: [],
    uses: 0,
  });
});
