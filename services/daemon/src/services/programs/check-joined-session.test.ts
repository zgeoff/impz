import { expect, onTestFinished, test } from 'bun:test';
import type { Socket } from 'node:net';
import {
  ActivitySchema,
  FRAME_TYPES,
  RequestSchema,
  ServicesListSchema,
  StartedSchema,
  decodeMessageFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import type { ImpID } from '../../core/tables/types';
import { requireAnswer } from '../../test-utils/core/require-answer';
import { waitForOutcome } from '../../test-utils/core/wait-for-outcome';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { revokeGrant } from '../../test-utils/services/revoke-grant';
import { seedGrant } from '../../test-utils/services/seed-grant';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { createTestPreparedSessions } from '../../test-utils/vm/create-test-prepared-sessions';
import { dialStubAgent } from '../../test-utils/vm/dial-stub-agent';
import { openExecStream } from '../../vm/agent-client/exec-stream';
import { readVmIdentity, writeVmIdentity } from '../../vm/sleep/vm-identity';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const gate = buildQueryGate('imp_cold_boots');

  const harness = await startTestImpd(stack, { wrapDatabase: gate.wrap });

  return Object.assign(harness, { stack, gate });
}

test('it refuses to start a session that requires the broker without a grant', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startTestGuest(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await expect(
    ctx.imps.openExec('dev', { argv: ['sh'], tty: true, session: 'main', require: ['broker'] }),
  ).rejects.toMatchObject({
    code: 'BROKER_NOT_READY',
    message: 'the imp has no grant, so the broker has nothing for it; grant it a secret first',
  });

  expect(agent.readExecs()).toBeEmpty();
});

test('it passes an attach that requires the broker to a session started with it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startTestGuest(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, 'dev', 'gh');

  const started = await ctx.imps.openExec('dev', {
    argv: ['sh'],
    tty: true,
    session: 'main',
    require: ['broker'],
  });

  started.close();

  const attached = await ctx.imps.openExec('dev', {
    argv: ['sh'],
    tty: true,
    session: 'main',
    require: ['broker'],
  });

  attached.close();

  expect(attached.created).toBeFalse();
  expect(agent.readExecs()).toHaveLength(2);
});

test('it refuses an attach that requires the broker to a session started without it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startTestGuest(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, 'dev', 'gh');

  const plain = await ctx.imps.openExec('dev', { argv: ['sh'], tty: true, session: 'other' });

  ctx.stack.defer(() => {
    plain.close();
  });

  await expect(
    ctx.imps.openExec('dev', { argv: ['sh'], tty: true, session: 'other', require: ['broker'] }),
  ).rejects.toMatchObject({
    code: 'BROKER_NOT_READY',
    message: 'session other was started without the set-up; end it and start another',
  });

  expect(agent.readExecs()).toHaveLength(1);
});

test('it keeps the viewer during metadata checks and attaches after the grant was removed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startTestGuest(paths.vsockSocket, {
    stack: ctx.stack,
    lacks: ['session.attach-checked'],
  });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, imp.name, 'gh');

  const started = await ctx.imps.openExec(imp.name, {
    argv: ['sh'],
    tty: true,
    session: 'main',
    require: ['broker'],
  });

  onTestFinished(started.close);

  await revokeGrant(ctx, imp.name, 'gh');

  ctx.gate.arm();

  const opening = ctx.imps.openAttach(imp.name, { session: 'main', require: ['broker'] });

  await ctx.gate.reached;

  agent.writeOutput('main', Buffer.from('one more line'));

  const first = await started.events().next();

  ctx.gate.release();

  const attached = await opening;

  onTestFinished(attached.close);
  invariant(started.output?.continuity === 'offsets');
  invariant(attached.output?.continuity === 'offsets');

  expect({
    created: attached.created,
    generation: attached.output.executionGeneration,
    execs: agent.readExecs().length,
    event: first.value,
  }).toStrictEqual({
    created: false,
    generation: started.output.executionGeneration,
    execs: 1,
    event: { type: 'stdout', data: Buffer.from('one more line') },
  });
});

test('it refuses a direct attach to an unprepared generation without replacing its viewer', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startTestGuest(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, 'dev', 'gh');

  const other = await ctx.imps.openExec(imp.name, {
    argv: ['sh'],
    tty: true,
    session: 'other',
    require: ['broker'],
  });

  other.close();

  const otherRun = agent.readSession('other');

  invariant(otherRun);

  const plain = await ctx.imps.openExec(imp.name, { argv: ['sh'], tty: true, session: 'main' });

  onTestFinished(plain.close);

  const run = agent.readSession('main');

  invariant(run);

  await expect(
    ctx.imps.openAttach(imp.name, { session: 'main', require: ['broker'] }),
  ).rejects.toMatchObject({
    code: 'BROKER_NOT_READY',
    message: 'session main was started without the set-up; end it and start another',
  });

  const sessions = await createTestPreparedSessions(ctx.db);

  const prepared = {
    main: await sessions.probe(imp.id, run.generation),
    other: await sessions.probe(imp.id, otherRun.generation),
  };

  agent.writeOutput('main', Buffer.from('still attached'));

  const first = await plain.events().next();

  expect({
    prepared,
    execs: agent.readExecs().length,
    uses: ctx.imps.tracker.count(imp.id),
    event: first.value,
  }).toStrictEqual({
    prepared: { main: false, other: true },
    execs: 2,
    uses: 1,
    event: { type: 'stdout', data: Buffer.from('still attached') },
  });
});

test('it finishes attaching to the checked generation before a same-name program can replace it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startTestGuest(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, imp.name, 'gh');

  const started = await ctx.imps.openExec(imp.name, {
    argv: ['sh'],
    tty: true,
    session: 'main',
    require: ['broker'],
  });

  started.close();

  await waitFor(() => {
    expect(agent.readSession('main')?.isAttached).toBeFalse();
  });

  ctx.gate.arm('prepared_sessions');

  const opening = ctx.imps.openAttach(imp.name, { session: 'main', require: ['broker'] });

  await ctx.gate.reached;

  agent.exitProgram('main', { code: 0, signal: 0 });

  const replacing = ctx.imps.openExec(imp.name, { argv: ['other'], tty: true, session: 'main' });

  const duringCheck = await waitForOutcome(replacing, 100);

  ctx.gate.release();

  const attached = await opening;

  onTestFinished(attached.close);

  const replacement = await replacing;

  onTestFinished(replacement.close);

  expect({ duringCheck, created: replacement.created, output: attached.output }).toMatchObject({
    duringCheck: 'hung',
    created: true,
    output: started.output,
  });
});

test.each([
  { agent: 'a current agent', lacks: [] },
  { agent: 'an agent from before checked attaches', lacks: ['session.attach-checked'] },
])(
  'it returns the boot and previous generation for a required attach after exit on $agent',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    const imp = await ctx.imps.createImp({ name: 'dev' });

    const paths = buildTestVmPaths(ctx.dataDir, imp.id);

    const agent = await startTestGuest(paths.vsockSocket, {
      stack: ctx.stack,
      lacks: row.lacks,
    });

    const identity = readVmIdentity(paths);

    invariant(identity);
    writeVmIdentity(paths, { ...identity, agentVersion: '0.18.0' });

    const started = await ctx.imps.openExec(imp.name, { argv: ['sh'], tty: true, session: 'main' });

    onTestFinished(started.close);
    invariant(started.output?.continuity === 'offsets');

    agent.writeOutput('main', Buffer.from('done'));
    agent.exitProgram('main', { code: 3, signal: 0 });

    await expect(
      ctx.imps.openAttach(imp.name, { session: 'main', require: ['broker'] }),
    ).rejects.toMatchObject({
      code: 'NO_SESSION',
      data: {
        bootID: started.output.bootID,
        coldBoots: started.output.coldBoots,
        previous: { executionGeneration: started.output.executionGeneration, end: 4, exitCode: 3 },
      },
    });
  },
);

test('it protects a replacement viewer even when a start bypasses the daemon session queue', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startTestGuest(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.18.0' });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, imp.name, 'gh');

  const started = await ctx.imps.openExec(imp.name, {
    argv: ['sh'],
    tty: true,
    session: 'main',
    require: ['broker'],
  });

  started.close();

  await waitFor(() => {
    expect(agent.readSession('main')?.isAttached).toBeFalse();
  });

  ctx.gate.arm('prepared_sessions');

  const opening = ctx.imps.openAttach(imp.name, { session: 'main', require: ['broker'] });

  await ctx.gate.reached;

  agent.exitProgram('main', { code: 0, signal: 0 });

  const replacement = await openExecStream(dialStubAgent(paths.vsockSocket), {
    argv: ['other'],
    tty: true,
    session: 'main',
  });

  onTestFinished(replacement.close);

  const refused = expect(opening).rejects.toMatchObject({ code: 'BROKER_NOT_READY' });

  ctx.gate.release();

  await refused;

  agent.writeOutput('main', Buffer.from('still attached'));

  const first = await replacement.events().next();

  expect(first.value).toStrictEqual({ type: 'stdout', data: Buffer.from('still attached') });
});

test.each([{}, { wake: true }, { wake: false }])(
  'it leaves an imp asleep for a required attach with options %p',
  async (options) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    const imp = await ctx.imps.createImp({ name: 'dev' });

    await ctx.imps.sleepImp({ id: imp.id, by: 'impd' });

    await expect(
      ctx.imps.openAttach(imp.name, {
        session: 'main',
        require: ['broker'],
        ...options,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE', data: { state: 'sleeping' } });

    const record = await ctx.impd.tableCore.imps.readImp(toTagged<ImpID>(imp.id));

    expect(record?.state).toBe('sleeping');
  },
);

test.each([{ require: ['broker'] }, { wake: false }] as const)(
  'it asks and starts nothing for an attach with options %p that waits while its guest falls asleep',
  async (options) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    const imp = await ctx.imps.createImp({ name: 'dev' });

    const agent = await startStubAgent(
      buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
      (socket) => {
        socket.destroy();
      },
      { stack: ctx.stack },
    );

    const pause = ctx.fake.holdCall('pause', 'before');

    ctx.stack.defer(pause.release);

    const sleeping = ctx.imps.sleepImp({ id: imp.id, by: 'impd' });

    await pause.reached;

    const before = {
      requests: agent.received.length,
      boots: ctx.fake.boots.length,
      wakes: ctx.fake.wakes.length,
    };

    const refused = expect(
      ctx.imps.openAttach(imp.name, { session: 'main', ...options }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE', data: { state: 'sleeping' } });

    // the attach has asked for the guest, and the sleep holds the turn it needs
    await waitFor(() => {
      expect(ctx.imps.tracker.count(imp.id, 'exec')).toBe(1);
    });

    pause.release();

    await sleeping;
    await refused;

    expect({
      requests: agent.received.length,
      boots: ctx.fake.boots.length,
      wakes: ctx.fake.wakes.length,
    }).toStrictEqual(before);
  },
);

test.each([
  { op: 'activity', options: { require: ['broker'] }, error: 'agent activity: no response' },
  {
    op: 'session.attach-checked',
    options: { require: ['broker'] },
    error: 'agent closed the exec connection before the process started',
  },
  {
    op: 'session.attach',
    options: { wake: false },
    error: 'agent closed the exec connection before the process started',
  },
] as const)(
  'it starts nothing for an attach when the guest sleeps before it answers $op',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    const imp = await ctx.imps.createImp({ name: 'dev' });

    const asked = Promise.withResolvers<Socket>();

    await startStubAgent(
      buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
      (socket, frame) => {
        const request = decodeMessageFrame(RequestSchema, frame);

        if (request.op === row.op && Bun.peek.status(asked.promise) === 'pending') {
          asked.resolve(socket);
        } else if (request.op === 'activity') {
          socket.end(encodeMessageFrame(FRAME_TYPES.response, ActivitySchema, {}));
        } else if (request.op === 'services.list') {
          socket.end(
            encodeMessageFrame(FRAME_TYPES.response, ServicesListSchema, {
              services: [],
              imageUser: '0',
            }),
          );
        } else {
          socket.destroy();
        }
      },
      { stack: ctx.stack },
    );

    const startsBefore = { boots: ctx.fake.boots.length, wakes: ctx.fake.wakes.length };
    const opening = ctx.imps.openAttach(imp.name, { session: 'main', ...row.options });
    const refused = expect(opening).rejects.toThrow(row.error);

    const line = await Promise.race([asked.promise, refused]);

    invariant(line, `the guest never received ${row.op}`);

    onTestFinished(() => {
      line.destroy();
    });

    await ctx.imps.sleepImp({ id: imp.id, by: 'impd' });

    expect({ opening: Bun.peek.status(opening), socket: line.readyState }).toStrictEqual({
      opening: 'pending',
      socket: 'open',
    });

    // the guest that sleeps drops its lines
    line.destroy();

    await refused;

    const record = await ctx.impd.tableCore.imps.readImp(toTagged<ImpID>(imp.id));

    expect({
      state: record?.state,
      starts: { boots: ctx.fake.boots.length, wakes: ctx.fake.wakes.length },
      uses: ctx.imps.tracker.count(imp.id, 'exec'),
    }).toStrictEqual({ state: 'sleeping', starts: startsBefore, uses: 0 });
  },
);

test.each([{}, { wake: true }])(
  'it wakes an imp and attaches to the same session for an ordinary attach with options %p',
  async (options) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    const imp = await ctx.imps.createImp({ name: 'dev' });

    const paths = buildTestVmPaths(ctx.dataDir, imp.id);

    const agent = await startTestGuest(paths.vsockSocket, { stack: ctx.stack });

    const identity = readVmIdentity(paths);

    invariant(identity);
    writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

    const started = await ctx.imps.openExec(imp.name, { argv: ['sh'], tty: true, session: 'main' });

    onTestFinished(started.close);

    started.close();

    invariant(started.output?.continuity === 'offsets');

    await waitFor(() => {
      expect(agent.readSession('main')?.isAttached).toBeFalse();
    });

    await ctx.imps.sleepImp({ id: imp.id, by: 'impd' });

    const attached = await ctx.imps.openAttach(imp.name, {
      session: 'main',
      ...options,
    });

    onTestFinished(attached.close);
    invariant(attached.output?.continuity === 'offsets');

    const record = await ctx.impd.tableCore.imps.readImp(toTagged<ImpID>(imp.id));

    expect({
      state: record?.state,
      created: attached.created,
      generation: attached.output.executionGeneration,
      execs: agent.readExecs().length,
    }).toStrictEqual({
      state: 'running',
      created: false,
      generation: started.output.executionGeneration,
      execs: 1,
    });
  },
);

test('it closes the guest viewer and lets the use go when the caller leaves during cold-boot lookup', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const viewer = { closed: false };

  await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket) => {
      ctx.gate.arm();

      socket.once('close', () => {
        viewer.closed = true;
      });

      socket.write(
        encodeMessageFrame(FRAME_TYPES.started, StartedSchema, {
          pid: 9,
          session: 'main',
          output: {
            executionGeneration: 'a'.repeat(32),
            bootId: '6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f',
          },
        }),
      );
    },
    { stack: ctx.stack },
  );

  const controller = new AbortController();

  const opening = ctx.imps.openAttach(imp.name, { session: 'main' }, { signal: controller.signal });
  const cancelled = expect(opening).rejects.toThrow('viewer left');

  await ctx.gate.reached;

  controller.abort(new Error('viewer left'));

  try {
    await waitFor(
      () => {
        expect({ ...viewer, uses: ctx.imps.tracker.count(imp.id, 'exec') }).toStrictEqual({
          closed: true,
          uses: 0,
        });
      },
      { timeoutMs: 500 },
    );
  } finally {
    ctx.gate.release();

    await cancelled;
  }
});

test('it leaves the viewer of a session its output after a refused attach', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startTestGuest(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, 'dev', 'gh');

  const plain = await ctx.imps.openExec('dev', { argv: ['sh'], tty: true, session: 'other' });

  ctx.stack.defer(() => {
    plain.close();
  });

  await expect(
    ctx.imps.openExec('dev', { argv: ['sh'], tty: true, session: 'other', require: ['broker'] }),
  ).rejects.toMatchObject({ code: 'BROKER_NOT_READY' });

  agent.writeOutput('other', Buffer.from('still'));

  const first = await plain.events().next();

  expect(first.value).toStrictEqual({ type: 'stdout', data: Buffer.from('still') });
});

test('it passes an attach that requires the broker after an impd restart', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startTestGuest(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, 'dev', 'gh');

  const started = await ctx.imps.openExec('dev', {
    argv: ['sh'],
    tty: true,
    session: 'main',
    require: ['broker'],
  });

  started.close();

  const restarted = await ctx.restartImpd();

  const resumed = await restarted.imps.openExec('dev', {
    argv: ['sh'],
    tty: true,
    session: 'main',
    require: ['broker'],
  });

  resumed.close();

  expect(resumed.created).toBeFalse();
  expect(agent.readExecs()).toHaveLength(2);
});

test('it refuses an attach that requires the broker to a session a cold boot started without it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startTestGuest(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, 'dev', 'gh');

  const started = await ctx.imps.openExec('dev', {
    argv: ['sh'],
    tty: true,
    session: 'main',
    require: ['broker'],
  });

  started.close();

  const restarted = await ctx.restartImpd();

  await restarted.imps.withImp({ id: imp.id, by: 'impd' }, async (locked) => {
    const halted = await restarted.imps.haltImp(locked, 'asked');

    await restarted.imps.requireRunningImp(requireAnswer(halted));
  });

  await agent.reboot();

  const booted = readVmIdentity(paths);

  invariant(booted);
  writeVmIdentity(paths, { ...booted, agentVersion: '0.16.0' });

  const plain = await restarted.imps.openExec('dev', { argv: ['sh'], tty: true, session: 'main' });

  plain.close();

  await expect(
    restarted.imps.openExec('dev', {
      argv: ['sh'],
      tty: true,
      session: 'main',
      require: ['broker'],
    }),
  ).rejects.toMatchObject({
    code: 'BROKER_NOT_READY',
    message: 'session main was started without the set-up; end it and start another',
  });
});

test('it keeps the record of an exited run while it is listed, so a resume of it passes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startTestGuest(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, 'dev', 'gh');

  const first = await ctx.imps.openExec('dev', {
    argv: ['sh'],
    tty: true,
    session: 'main',
    require: ['broker'],
  });

  first.close();

  const run = agent.readSession('main');

  invariant(run);

  await waitFor(() => {
    expect(agent.readSession('main')?.isAttached).toBeFalse();
  });

  agent.exitProgram('main', { code: 0, signal: 0 });

  const other = await ctx.imps.openExec('dev', {
    argv: ['sh'],
    tty: true,
    session: 'other',
    require: ['broker'],
  });

  other.close();

  const resumed = await ctx.imps.openExec('dev', {
    argv: ['sh'],
    tty: true,
    session: 'main',
    require: ['broker'],
    resumeFrom: { executionGeneration: run.generation, offset: 0 },
  });

  resumed.close();

  expect(resumed.created).toBeFalse();
  expect(agent.readExecs()).toHaveLength(3);
});

test('it refuses a resume of an exited run started without the requirement before the agent', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startTestGuest(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, 'dev', 'gh');

  const plain = await ctx.imps.openExec('dev', { argv: ['sh'], tty: true, session: 'job' });

  plain.close();

  const run = agent.readSession('job');

  invariant(run);

  await waitFor(() => {
    expect(agent.readSession('job')?.isAttached).toBeFalse();
  });

  agent.exitProgram('job', { code: 0, signal: 0 });

  await expect(
    ctx.imps.openExec('dev', {
      argv: ['sh'],
      tty: true,
      session: 'job',
      require: ['broker'],
      resumeFrom: { executionGeneration: run.generation, offset: 0 },
    }),
  ).rejects.toMatchObject({
    code: 'BROKER_NOT_READY',
    message: 'session job was started without the set-up; end it and start another',
  });

  expect(agent.readExecs()).toHaveLength(1);
});
