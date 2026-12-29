import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { probeBrokerSession } from '../../platform/db/write-broker-session';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { startStubSessionAgent } from '../../test-utils/vm/start-stub-session-agent';
import { readVmIdentity, writeVmIdentity } from '../../vm/sleep/vm-identity';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  return Object.assign(harness, { stack });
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

test('it attaches directly to the prepared generation even after its grant is removed', async () => {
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

  await ctx.broker.removeGrant({ kind: 'name', name: imp.name }, 'gh');

  const attached = await ctx.imps.openAttach(imp.name, { session: 'main', require: ['broker'] });

  onTestFinished(attached.close);

  expect({
    created: attached.created,
    output: attached.output,
    execs: agent.readExecs().length,
  }).toStrictEqual({ created: false, output: started.output, execs: 1 });
});

test('it refuses a direct attach to an unprepared generation without writing a record', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startStubSessionAgent(paths.vsockSocket, { stack: ctx.stack });

  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  const plain = await ctx.imps.openExec(imp.name, { argv: ['sh'], tty: true, session: 'main' });

  plain.close();

  const run = agent.readRun('main');

  invariant(run);

  await expect(
    ctx.imps.openAttach(imp.name, { session: 'main', require: ['broker'] }),
  ).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: { detail: 'session main was started without the broker requirement' },
  });

  const prepared = await probeBrokerSession(ctx.db, imp.id, run.generation);

  expect({
    prepared,
    execs: agent.readExecs().length,
    uses: ctx.imps.tracker.count(imp.id),
  }).toStrictEqual({ prepared: false, execs: 1, uses: 0 });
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
