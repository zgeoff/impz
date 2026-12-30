import { expect, onTestFinished, test } from 'bun:test';
import type { Socket } from 'node:net';
import { FRAME_TYPES, StartedSchema, encodeMessageFrame } from '@impz/agent-protocol';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { probeBrokerSession } from '../../platform/db/write-broker-session';
import { waitForOutcome } from '../../test-utils/imps/wait-for-outcome';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { dialStubAgent } from '../../test-utils/vm/dial-stub-agent';
import { startStubSessionAgent } from '../../test-utils/vm/start-stub-session-agent';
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

  const agent = await startStubSessionAgent(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await expect(
    ctx.imps.openExec('dev', { argv: ['sh'], tty: true, session: 'main', require: ['broker'] }),
  ).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: {
      reason: 'broker_not_ready',
      detail: 'the imp has no grant, so impd sets no broker variables',
    },
  });

  expect(agent.readExecs()).toBeEmpty();
});

test('it passes an attach that requires the broker to a session started with it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startStubSessionAgent(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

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

  const agent = await startStubSessionAgent(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  const plain = await ctx.imps.openExec('dev', { argv: ['sh'], tty: true, session: 'other' });

  ctx.stack.defer(() => {
    plain.close();
  });

  await expect(
    ctx.imps.openExec('dev', { argv: ['sh'], tty: true, session: 'other', require: ['broker'] }),
  ).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: {
      reason: 'broker_not_ready',
      detail: 'session other was started without the broker requirement',
    },
  });

  expect(agent.readExecs()).toHaveLength(1);
});

test('it keeps the viewer during metadata checks and attaches after the grant was removed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startStubSessionAgent(paths.vsockSocket, {
    stack: ctx.stack,
    release: 'before-checked-attach',
  });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.broker.addGrant({ kind: 'name', name: imp.name }, 'gh');

  const started = await ctx.imps.openExec(imp.name, {
    argv: ['sh'],
    tty: true,
    session: 'main',
    require: ['broker'],
  });

  onTestFinished(started.close);

  await ctx.broker.removeGrant({ kind: 'name', name: imp.name }, 'gh');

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

  const agent = await startStubSessionAgent(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  const other = await ctx.imps.openExec(imp.name, {
    argv: ['sh'],
    tty: true,
    session: 'other',
    require: ['broker'],
  });

  other.close();

  const otherRun = agent.readRun('other');

  invariant(otherRun);

  const plain = await ctx.imps.openExec(imp.name, { argv: ['sh'], tty: true, session: 'main' });

  onTestFinished(plain.close);

  const run = agent.readRun('main');

  invariant(run);

  await expect(
    ctx.imps.openAttach(imp.name, { session: 'main', require: ['broker'] }),
  ).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: { detail: 'session main was started without the broker requirement' },
  });

  const prepared = {
    main: await probeBrokerSession(ctx.db, imp.id, run.generation),
    other: await probeBrokerSession(ctx.db, imp.id, otherRun.generation),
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

  const agent = await startStubSessionAgent(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.broker.addGrant({ kind: 'name', name: imp.name }, 'gh');

  const started = await ctx.imps.openExec(imp.name, {
    argv: ['sh'],
    tty: true,
    session: 'main',
    require: ['broker'],
  });

  started.close();

  await waitFor(() => {
    expect(agent.readRun('main')?.isAttached).toBeFalse();
  });

  ctx.gate.arm('broker_sessions');

  const opening = ctx.imps.openAttach(imp.name, { session: 'main', require: ['broker'] });

  await ctx.gate.reached;

  agent.exitRun('main', { code: 0, signal: 0 });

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

test.each([undefined, 'before-checked-attach'] as const)(
  'it returns the boot and previous generation for a required attach after exit on agent %p',
  async (release) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    const imp = await ctx.imps.createImp({ name: 'dev' });

    const paths = buildTestVmPaths(ctx.dataDir, imp.id);

    const agent = await startStubSessionAgent(paths.vsockSocket, {
      stack: ctx.stack,
      ...(release === undefined ? {} : { release }),
    });

    const identity = readVmIdentity(paths);

    invariant(identity);
    writeVmIdentity(paths, { ...identity, agentVersion: '0.18.0' });

    const started = await ctx.imps.openExec(imp.name, { argv: ['sh'], tty: true, session: 'main' });

    onTestFinished(started.close);
    invariant(started.output?.continuity === 'offsets');

    agent.writeOutput('main', Buffer.from('done'));
    agent.exitRun('main', { code: 3, signal: 0 });

    await expect(
      ctx.imps.openAttach(imp.name, { session: 'main', require: ['broker'] }),
    ).rejects.toMatchObject({
      code: 'NO_SESSION',
      data: {
        bootId: started.output.bootId,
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

  const agent = await startStubSessionAgent(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.18.0' });

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.broker.addGrant({ kind: 'name', name: imp.name }, 'gh');

  const started = await ctx.imps.openExec(imp.name, {
    argv: ['sh'],
    tty: true,
    session: 'main',
    require: ['broker'],
  });

  started.close();

  await waitFor(() => {
    expect(agent.readRun('main')?.isAttached).toBeFalse();
  });

  ctx.gate.arm('broker_sessions');

  const opening = ctx.imps.openAttach(imp.name, { session: 'main', require: ['broker'] });

  await ctx.gate.reached;

  agent.exitRun('main', { code: 0, signal: 0 });

  const replacement = await openExecStream(dialStubAgent(paths.vsockSocket), {
    argv: ['other'],
    tty: true,
    session: 'main',
  });

  onTestFinished(replacement.close);

  const refused = expect(opening).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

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

    await ctx.imps.sleepImp({ kind: 'name', name: imp.name });

    await expect(
      ctx.imps.openAttach(imp.name, {
        session: 'main',
        require: ['broker'],
        ...options,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE', data: { state: 'sleeping' } });

    const record = await ctx.imps.readImpRecord(imp.name);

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

    const sleeping = ctx.imps.sleepImp({ kind: 'name', name: imp.name });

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

test.each([{ require: ['broker'] }, { wake: false }] as const)(
  'it starts nothing for an attach with options %p whose guest falls asleep before it answers',
  async (options) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    const imp = await ctx.imps.createImp({ name: 'dev' });

    const asked = Promise.withResolvers<Socket>();

    // an agent that takes a request and never answers it
    await startStubAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, asked.resolve, {
      stack: ctx.stack,
    });

    const startsBefore = { boots: ctx.fake.boots.length, wakes: ctx.fake.wakes.length };
    const opening = ctx.imps.openAttach(imp.name, { session: 'main', ...options });
    const refused = expect(opening).rejects.toThrow();

    const line = await asked.promise;

    await ctx.imps.sleepImp({ kind: 'name', name: imp.name });

    // the guest that sleeps drops its lines
    line.destroy();

    await refused;

    const record = await ctx.imps.readImpRecord(imp.name);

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

    const agent = await startStubSessionAgent(paths.vsockSocket, { stack: ctx.stack });

    const identity = readVmIdentity(paths);

    invariant(identity);
    writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

    const started = await ctx.imps.openExec(imp.name, { argv: ['sh'], tty: true, session: 'main' });

    onTestFinished(started.close);

    started.close();

    invariant(started.output?.continuity === 'offsets');

    await waitFor(() => {
      expect(agent.readRun('main')?.isAttached).toBeFalse();
    });

    await ctx.imps.sleepImp({ kind: 'name', name: imp.name });

    const attached = await ctx.imps.openAttach(imp.name, {
      session: 'main',
      ...options,
    });

    onTestFinished(attached.close);
    invariant(attached.output?.continuity === 'offsets');

    const record = await ctx.imps.readImpRecord(imp.name);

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

  const opening = ctx.imps.openAttach(
    imp.name,
    { session: 'main' },
    {
      kind: 'name',
      name: imp.name,
      signal: controller.signal,
    },
  );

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

  const agent = await startStubSessionAgent(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  const plain = await ctx.imps.openExec('dev', { argv: ['sh'], tty: true, session: 'other' });

  ctx.stack.defer(() => {
    plain.close();
  });

  await expect(
    ctx.imps.openExec('dev', { argv: ['sh'], tty: true, session: 'other', require: ['broker'] }),
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  agent.writeOutput('other', Buffer.from('still'));

  const first = await plain.events().next();

  expect(first.value).toStrictEqual({ type: 'stdout', data: Buffer.from('still') });
});

test('it passes an attach that requires the broker after an impd restart', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startStubSessionAgent(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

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

  const agent = await startStubSessionAgent(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  const started = await ctx.imps.openExec('dev', {
    argv: ['sh'],
    tty: true,
    session: 'main',
    require: ['broker'],
  });

  started.close();

  const restarted = await ctx.restartImpd();

  await restarted.imps.withImp({ kind: 'name', name: 'dev' }, async (locked) => {
    const halted = await restarted.imps.haltImp(locked, 'asked');

    await restarted.imps.requireRunningImp(halted);
  });

  agent.clearRuns();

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
    code: 'PRECONDITION_FAILED',
    data: {
      reason: 'broker_not_ready',
      detail: 'session main was started without the broker requirement',
    },
  });
});

test('it keeps the record of an exited run while it is listed, so a resume of it passes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startStubSessionAgent(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  const first = await ctx.imps.openExec('dev', {
    argv: ['sh'],
    tty: true,
    session: 'main',
    require: ['broker'],
  });

  first.close();

  const run = agent.readRun('main');

  invariant(run);

  await waitFor(() => {
    expect(agent.readRun('main')?.isAttached).toBeFalse();
  });

  agent.exitRun('main', { code: 0, signal: 0 });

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

  const agent = await startStubSessionAgent(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  const plain = await ctx.imps.openExec('dev', { argv: ['sh'], tty: true, session: 'job' });

  plain.close();

  const run = agent.readRun('job');

  invariant(run);

  await waitFor(() => {
    expect(agent.readRun('job')?.isAttached).toBeFalse();
  });

  agent.exitRun('job', { code: 0, signal: 0 });

  await expect(
    ctx.imps.openExec('dev', {
      argv: ['sh'],
      tty: true,
      session: 'job',
      require: ['broker'],
      resumeFrom: { executionGeneration: run.generation, offset: 0 },
    }),
  ).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: {
      reason: 'broker_not_ready',
      detail: 'session job was started without the broker requirement',
    },
  });

  expect(agent.readExecs()).toHaveLength(1);
});
