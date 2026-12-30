import { expect, jest, onTestFinished, test } from 'bun:test';
import { rmSync } from 'node:fs';
import {
  FRAME_TYPES,
  OKSchema,
  StartedSchema,
  decodeJsonPayload,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import invariant from 'tiny-invariant';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { buildStubExecAgent } from '../../test-utils/vm/build-stub-exec-agent';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { startHoldingVsock } from '../../test-utils/vm/start-holding-vsock';
import { startStubSessionAgent } from '../../test-utils/vm/start-stub-session-agent';
import { readVmIdentity, writeVmIdentity } from '../../vm/sleep/vm-identity';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  return Object.assign(harness, { stack });
}

test('it refuses a session exec on an agent from before sessions before it connects', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
    },
    { stack: ctx.stack },
  );

  await expect(
    ctx.imps.openExec('dev', { argv: ['sh'], tty: true, session: 'main' }),
  ).rejects.toMatchObject({ code: 'AGENT_OUTDATED' });

  expect(agent.received).toBeEmpty();
  expect(ctx.imps.tracker.count(imp.id)).toBe(0);
});

test('it refuses an outer exec to an imp with no agent version on record', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startStubAgent(
    paths.vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
    },
    { stack: ctx.stack },
  );

  rmSync(paths.vmIdentity);

  const opening = ctx.imps.openExec('dev', { argv: ['sh'], tty: true, outer: true }, 'outer-exec');

  await expect(opening).rejects.toMatchObject({ code: 'AGENT_OUTDATED' });
  await expect(opening).rejects.toThrow("impd has no record of the imp's agent version");

  expect(agent.received).toBeEmpty();
});

test.each([
  ['a version that does not parse', 'dev'],
  ['a version from before outer exec', '0.15.0'],
])('it refuses an outer exec to an agent with %s', async (_label, agentVersion) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion });

  const agent = await startStubAgent(
    paths.vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
    },
    { stack: ctx.stack },
  );

  await expect(
    ctx.imps.openExec('dev', { argv: ['sh'], tty: true, outer: true }, 'outer-exec'),
  ).rejects.toMatchObject({ code: 'AGENT_OUTDATED' });

  expect(agent.received).toBeEmpty();
});

test('it names the imp and the op when the session lookup of a broker exec cannot connect to its agent', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.18.0' });

  const vsock = await startHoldingVsock(paths.vsockSocket, {
    connections: 1,
    stack: ctx.stack,
  });

  await ctx.broker.addSecret({
    name: 'gh',
    kind: 'github',
    value: 'ghp_SECRET',
  });

  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  jest.useFakeTimers();

  onTestFinished(() => {
    jest.useRealTimers();
  });

  const opening = ctx.imps.openExec('dev', {
    argv: ['sh'],
    tty: true,
    session: 'main',
    require: ['broker'],
  });

  const settled = Promise.allSettled([opening]);

  await vsock.connected;

  jest.advanceTimersByTime(1000);

  const [opened] = await settled;

  expect(opened).toStrictEqual({
    status: 'rejected',
    reason: expect.objectContaining({
      code: 'BAD_GATEWAY',
      message: expect.stringMatching(
        /^dev: the agent connection for exec failed: agent connection timed out after 1000 ms \(the dial was at the awaiting-ok stage after \d+ ms\)$/u,
      ),
    }),
  });

  expect(
    logs.filter((line) => line.includes('the agent connection for exec failed')),
  ).toStrictEqual([
    'WARNING impd.imps imp=dev the agent connection for exec failed at the awaiting-ok stage after 1000 ms',
  ]);
});

test('it sends an outer exec to an agent from 0.16.0', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.16.0' });

  const agent = await startStubAgent(
    paths.vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
    },
    { stack: ctx.stack },
  );

  const stream = await ctx.imps.openExec(
    'dev',
    { argv: ['sh'], tty: true, outer: true },
    'outer-exec',
  );

  stream.close();

  expect(agent.received.map((frame) => decodeJsonPayload(frame))).toStrictEqual([
    { op: 'exec.outer', argv: ['sh'], tty: true },
  ]);
});

test('it opens an exec with the ID of the imp it opened in', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  await startStubAgent(
    paths.vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
    },
    { stack: ctx.stack },
  );

  const stream = await ctx.imps.openExec('dev', { argv: ['sh'], tty: true });

  stream.close();

  expect(stream.impId).toBe(imp.id);
});

test('it runs an exec through the agent for the resolved VM', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const agent = buildStubExecAgent();

  await startStubAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, agent.readFrame, {
    stack: ctx.stack,
  });

  const stream = await ctx.imps.openExec(imp.name, { argv: ['fail'], tty: false });

  onTestFinished(stream.close);

  const events = await Array.fromAsync(stream.events());

  expect({ impID: stream.impId, exit: events.at(-1) }).toStrictEqual({
    impID: imp.id,
    exit: { type: 'exit', code: 3, signal: 0 },
  });
});

test.each([
  { label: 'plain', request: { argv: ['true'], tty: false } },
  { label: 'broker', request: { argv: ['true'], tty: false, require: ['broker'] as const } },
])(
  'it fails a $label exec on an imp read before its name moved, and runs nothing in the other',
  async (example) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');
    await ctx.imps.createImp({ name: 'dev' });

    const read = await ctx.imps.readImpRecord('dev');

    await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

    const after = await ctx.imps.createImp({ name: 'dev' });

    const agent = await startStubAgent(
      buildTestVmPaths(ctx.dataDir, after.id).vsockSocket,
      (socket) => {
        socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
      },
      { stack: ctx.stack },
    );

    invariant(read !== undefined, 'the read found the first imp');

    const opening = ctx.imps.openExec('dev', example.request, undefined, {
      kind: 'resolved',
      imp: read,
    });

    await expect(opening).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'imp dev not found',
    });

    expect(agent.received).toStrictEqual([]);
  },
);

test('it fails an exec on a name read as holding no imp as not found, and runs nothing in an imp made under it since', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const after = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startStubAgent(
    buildTestVmPaths(ctx.dataDir, after.id).vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
    },
    { stack: ctx.stack },
  );

  const opening = ctx.imps.openExec('dev', { argv: ['sh'], tty: false }, undefined, {
    kind: 'none',
    name: 'dev',
  });

  await expect(opening).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'imp dev not found' });

  expect(agent.received).toStrictEqual([]);
});

test('it fails an attach on an imp read before its name moved to another imp as not found, and runs nothing in the other', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  const read = await ctx.imps.readImpRecord('dev');

  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

  const after = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startStubAgent(
    buildTestVmPaths(ctx.dataDir, after.id).vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
    },
    { stack: ctx.stack },
  );

  invariant(read !== undefined, 'the read found the first imp');

  const attaching = ctx.imps.openAttach('dev', { session: 's1' }, { kind: 'resolved', imp: read });

  await expect(attaching).rejects.toMatchObject({ code: 'NOT_FOUND' });

  expect(agent.received).toStrictEqual([]);
});

test('it refuses an exec without CAP_SYS_ADMIN to an agent from before 0.20.0', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.19.0' });

  const agent = await startStubAgent(
    paths.vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
    },
    { stack: ctx.stack },
  );

  const opening = ctx.imps.openExec('dev', { argv: ['sh'], tty: true, dropSysAdmin: true });

  await expect(opening).rejects.toMatchObject({ code: 'AGENT_OUTDATED' });
  await expect(opening).rejects.toThrow('no exec without CAP_SYS_ADMIN');

  expect(agent.received).toBeEmpty();
});

test('it refuses an exec without CAP_SYS_ADMIN to an imp with no agent version on record', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const agent = await startStubAgent(
    paths.vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
    },
    { stack: ctx.stack },
  );

  rmSync(paths.vmIdentity);

  await expect(
    ctx.imps.openExec('dev', { argv: ['sh'], tty: true, dropSysAdmin: true }),
  ).rejects.toMatchObject({ code: 'AGENT_OUTDATED' });

  expect(agent.received).toBeEmpty();
});

test('it sends an exec without CAP_SYS_ADMIN to an agent from 0.20.0', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.20.0' });

  const agent = await startStubAgent(
    paths.vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
    },
    { stack: ctx.stack },
  );

  const stream = await ctx.imps.openExec('dev', { argv: ['sh'], tty: true, dropSysAdmin: true });

  stream.close();

  expect(agent.received.map((frame) => decodeJsonPayload(frame))).toStrictEqual([
    { op: 'exec', argv: ['sh'], tty: true, drop_sys_admin: true },
  ]);
});

test('it refuses an attach without a wake to an image builder', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'imp-build-x', kind: 'builder' });

  await expect(
    ctx.imps.openAttach('imp-build-x', { session: 'main', wake: false }),
  ).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'imp-build-x is an image builder that impd made for one build; only remove reaches it',
  });
});

test('it refuses an exec that requires the broker without a grant', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startStubSessionAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  await expect(
    ctx.imps.openExec('dev', { argv: ['true'], tty: false, require: ['broker'] }),
  ).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: {
      reason: 'broker_not_ready',
      detail: 'the imp has no grant, so impd sets no broker variables',
    },
  });

  expect(agent.readExecs()).toBeEmpty();
});

test('it runs an exec without the requirement on an imp with no grant', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startStubSessionAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  const stream = await ctx.imps.openExec('dev', { argv: ['true'], tty: false });

  stream.close();

  expect(agent.readExecs()).toHaveLength(1);
});

test('it never sends the requirement to the agent', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startStubSessionAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  const stream = await ctx.imps.openExec('dev', {
    argv: ['true'],
    tty: false,
    require: ['broker'],
  });

  stream.close();

  const [sent] = agent.readExecPayloads();

  invariant(sent !== undefined);

  expect(sent).not.toHaveProperty('require');
});

test('it refuses an env that replaces a broker variable, and names it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startStubSessionAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  await expect(
    ctx.imps.openExec('dev', {
      argv: ['true'],
      tty: false,
      require: ['broker'],
      env: ['SSL_CERT_FILE=/tmp/mine.pem'],
    }),
  ).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: {
      reason: 'broker_not_ready',
      detail: "the exec's env sets SSL_CERT_FILE, which the broker sets",
    },
  });

  expect(agent.readExecs()).toBeEmpty();
});

test('it passes an env variable the broker does not set', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startStubSessionAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  const stream = await ctx.imps.openExec('dev', {
    argv: ['true'],
    tty: false,
    require: ['broker'],
    env: ['TERM=xterm'],
  });

  stream.close();

  expect(agent.readExecs()[0]?.env).toContain('TERM=xterm');
});

test('it refuses the broker requirement for an outer exec', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startStubSessionAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  await expect(
    ctx.imps.openExec(
      'dev',
      { argv: ['true'], tty: false, require: ['broker'], outer: true },
      'outer-exec',
    ),
  ).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: { reason: 'broker_not_ready', detail: 'an exec in the agent gets no broker variables' },
  });

  expect(agent.readExecs()).toBeEmpty();
});
