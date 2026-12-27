import { expect, mock, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import {
  ActivitySchema,
  FRAME_TYPES,
  RequestSchema,
  decodeMessageFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type { TestExec } from '@impz/testing';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpByName } from '../../../platform/db/list-imps';
import { buildCredentialGoneError } from '../../../platform/errors/build-credential-gone-error';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { dialStubAgent } from '../../../test-utils/vm/dial-stub-agent';
import { readSleepMeta } from '../../../test-utils/vm/read-sleep-meta';
import { startStubSessionAgent } from '../../../test-utils/vm/start-stub-session-agent';
import { openExecStream } from '../../../vm/agent-client/exec-stream';
import { sendActivity } from '../../../vm/agent-client/send-agent-request';

async function setupTest(
  options: Pick<TestImpdOptions, 'frozenClockMs'> & { customAgent?: boolean } = {},
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const runs: TestExec[] = [];

  const guest = {
    exec: async (run: TestExec) => {
      runs.push(run);

      await once(run.closed, 'abort');

      return { code: 0 };
    },
  };

  const harness = await startTestImpd(stack, {
    ...options,
    ...(options.customAgent !== true && { guest }),
  });

  const writeOutput = (chunk: string | Uint8Array) => {
    const [run] = runs;

    invariant(run);

    run.stdout.write(chunk);
  };

  return Object.assign(harness, { writeOutput, stack });
}

test('it lists a running imp’s sessions from an agent from before output offsets', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const vsockPath = buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket;

  const agent = await startStubSessionAgent(vsockPath, {
    release: 'before-offsets',
    stack: ctx.stack,
  });

  const main = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['sh'],
    tty: true,
    cols: 120,
    rows: 40,
    session: 'main',
  });

  ctx.stack.defer(() => {
    main.close();
  });

  const job = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['make'],
    tty: true,
    cols: 80,
    rows: 24,
    session: 'job',
  });

  job.close();

  await waitFor(() => {
    expect(agent.readRun('job')?.isAttached).toBeFalse();
  });

  agent.exitRun('job', { code: 137, signal: 9 });

  const sessions = await ctx.client.sessions.list({ name: 'dev' });

  expect(sessions).toStrictEqual([
    {
      name: 'job',
      pid: 9,
      argv: ['make'],
      state: 'exited',
      attached: false,
      cols: 80,
      rows: 24,
      startedAt: expect.toBeValidDate(),
      exit: { code: null, signal: 'SIGKILL' },
      continuity: 'none',
    },
    {
      name: 'main',
      pid: 9,
      argv: ['sh'],
      state: 'running',
      attached: true,
      cols: 120,
      rows: 40,
      startedAt: expect.toBeValidDate(),
      continuity: 'none',
    },
  ]);
});

test('it counts no sessions for an imp whose agent impd has not asked yet', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const vsockPath = buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket;

  const main = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['sh'],
    tty: true,
    session: 'main',
  });

  ctx.stack.defer(() => {
    main.close();
  });

  const got = await ctx.client.imps.get({ name: 'dev' });

  expect(got.sessions).toBeUndefined();
});

test('it counts an imp’s sessions on the imp and the host once it lists them', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const vsockPath = buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket;

  const main = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['sh'],
    tty: true,
    session: 'main',
  });

  ctx.stack.defer(() => {
    main.close();
  });

  const job = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['sh'],
    tty: true,
    session: 'job',
  });

  ctx.stack.defer(() => {
    job.close();
  });

  await ctx.client.sessions.list({ name: 'dev' });

  const got = await ctx.client.imps.get({ name: 'dev' });
  const info = await ctx.client.system.info();

  expect(got.sessions).toBe(2);
  expect(info.sessionCount).toBe(2);
});

test('it records the sessions that the idle loop’s activity read finds', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const vsockPath = buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket;

  const main = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['sh'],
    tty: true,
    session: 'main',
  });

  ctx.stack.defer(() => {
    main.close();
  });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  await ctx.impd.idle.runCheck();

  const activity = ctx.impd.activity?.readLast(record.id, record.vmId);

  const listed = await ctx.client.imps.list();

  expect(activity?.sessions.map((session) => session.name)).toStrictEqual(['main']);
  expect(listed[0]?.sessions).toBe(1);
});

test('it records a sleeping imp’s sessions as detached in its snapshot', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 9, 9, 12) });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const vsockPath = buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket;

  const main = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['sh'],
    tty: true,
    session: 'main',
  });

  ctx.stack.defer(() => {
    main.close();
  });

  const seen = await sendActivity(dialStubAgent(vsockPath));

  const [attached] = seen.sessions;

  invariant(attached);

  await ctx.client.imps.sleep({ name: 'dev' });

  const meta = await readSleepMeta(ctx.db, buildTestVmPaths(ctx.dataDir, imp.id).impId);

  expect(attached.attached).toBeTrue();

  expect(meta?.sessions).toStrictEqual([
    { ...attached, attached: false, observedUnixMs: ctx.now() },
  ]);
});

test('it lists a sleeping imp’s sessions without a wake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const vsockPath = buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket;

  const main = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['sh'],
    tty: true,
    session: 'main',
  });

  ctx.stack.defer(() => {
    main.close();
  });

  await ctx.client.imps.sleep({ name: 'dev' });

  const sessions = await ctx.client.sessions.list({ name: 'dev' });
  const got = await ctx.client.imps.get({ name: 'dev' });

  expect(sessions.map((session) => [session.name, session.attached])).toStrictEqual([
    ['main', false],
  ]);

  expect(got.state).toBe('sleeping');
  expect(got.sessions).toBe(1);
  expect(ctx.fake.wakes).toStrictEqual([]);
});

test('it lists no sessions for a stopped imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const vsockPath = buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket;

  const main = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['sh'],
    tty: true,
    session: 'main',
  });

  ctx.stack.defer(() => {
    main.close();
  });

  await ctx.client.sessions.list({ name: 'dev' });
  await ctx.client.imps.stop({ name: 'dev' });

  const sessions = await ctx.client.sessions.list({ name: 'dev' });
  const got = await ctx.client.imps.get({ name: 'dev' });

  expect(sessions).toStrictEqual([]);
  expect(got.sessions).toBe(0);
});

test('it wakes a sleeping imp for a kill, and ends the session', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const vsockPath = buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket;

  const main = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['sh'],
    tty: true,
    session: 'main',
  });

  ctx.stack.defer(() => {
    main.close();
  });

  const other = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['sh'],
    tty: true,
    session: 'other',
  });

  ctx.stack.defer(() => {
    other.close();
  });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.sessions.kill({ name: 'dev', session: 'main' });

  const got = await ctx.client.imps.get({ name: 'dev' });

  expect(ctx.fake.wakes).toHaveLength(1);

  const sessions = await ctx.client.sessions.list({ name: 'dev' });

  expect(sessions.map((session) => [session.name, session.state])).toStrictEqual([
    ['other', 'running'],
  ]);

  expect(got.state).toBe('running');
});

test('it drops a killed session from the sessions impd keeps', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const vsockPath = buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket;

  const main = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['sh'],
    tty: true,
    session: 'main',
  });

  ctx.stack.defer(() => {
    main.close();
  });

  const other = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['sh'],
    tty: true,
    session: 'other',
  });

  ctx.stack.defer(() => {
    other.close();
  });

  await ctx.client.sessions.list({ name: 'dev' });
  await ctx.client.sessions.kill({ name: 'dev', session: 'main' });

  const got = await ctx.client.imps.get({ name: 'dev' });

  expect(got.sessions).toBe(1);
});

test('it refuses a kill of a session the agent lacks as NOT_FOUND', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await expect(ctx.client.sessions.kill({ name: 'dev', session: 'main' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'session', name: 'main' },
  });
});

test('it refuses a kill on an agent from before sessions as AGENT_OUTDATED', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await startStubSessionAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    release: 'before-sessions',
    stack: ctx.stack,
  });

  await expect(ctx.client.sessions.kill({ name: 'dev', session: 'main' })).rejects.toMatchObject({
    code: 'AGENT_OUTDATED',
    cause: { response: { status: 409 } },
  });
});

test('it refuses a list of an unknown imp as NOT_FOUND', async () => {
  const ctx = await setupTest();

  await expect(ctx.client.sessions.list({ name: 'nope' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'imp', name: 'nope' },
  });
});

test('it lists a session’s generation, and its end as last seen, from an agent with offsets', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 9, 9, 12) });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const vsockPath = buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket;

  const main = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['sh'],
    tty: true,
    session: 'main',
  });

  ctx.stack.defer(() => {
    main.close();
  });

  ctx.writeOutput(Buffer.alloc(4096));

  const output = main.output;

  invariant(output?.continuity === 'offsets');

  const [session] = await ctx.client.sessions.list({ name: 'dev' });

  expect(session).toStrictEqual({
    name: 'main',
    pid: main.pid,
    argv: ['sh'],
    state: 'running',
    attached: true,
    cols: 80,
    rows: 24,
    startedAt: expect.toBeValidDate(),
    continuity: 'offsets',
    executionGeneration: output.executionGeneration,
    bootId: output.bootId,
    end: 4096,
    endObservedAt: new Date(ctx.now()),
  });
});

test('it keeps a session’s generation and when impd saw its end across a sleep', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 0, 1) });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const vsockPath = buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket;

  const main = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['sh'],
    tty: true,
    session: 'main',
  });

  ctx.stack.defer(() => {
    main.close();
  });

  ctx.writeOutput(Buffer.alloc(4096));

  const output = main.output;

  invariant(output?.continuity === 'offsets');

  await ctx.client.sessions.list({ name: 'dev' });

  ctx.advance(60_000);

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.advance(60_000);

  const [slept] = await ctx.client.sessions.list({ name: 'dev' });

  expect(slept).toStrictEqual({
    name: 'main',
    pid: main.pid,
    argv: ['sh'],
    state: 'running',
    attached: false,
    cols: 80,
    rows: 24,
    startedAt: expect.toBeValidDate(),
    continuity: 'offsets',
    executionGeneration: output.executionGeneration,
    bootId: output.bootId,
    end: 4096,
    endObservedAt: new Date(Date.UTC(2026, 0, 1) + 60_000),
  });
});

test('#removeSessionLogs refuses a caller whose guard fails once the imp is read', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const removing = ctx.impd.imps.removeSessionLogs({ kind: 'name', name: 'dev' }, {}, () =>
    Promise.reject(buildCredentialGoneError()),
  );

  await expect(removing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
});

test('#removeSessionLogs runs its guard after it finds the imp, so an unknown imp is not found', async () => {
  const ctx = await setupTest();

  const guard = mock(() => Promise.reject(buildCredentialGoneError()));
  const removing = ctx.impd.imps.removeSessionLogs({ kind: 'name', name: 'nobody' }, {}, guard);

  await expect(removing).rejects.toMatchObject({ code: 'NOT_FOUND' });

  expect(guard).not.toHaveBeenCalled();
});

test('it stamps the activity of a session kill with the clock', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 9, 9, 12) });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const vsockPath = buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket;

  const main = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['sh'],
    tty: true,
    session: 'main',
  });

  ctx.stack.defer(() => {
    main.close();
  });

  ctx.advance(25_000);

  await ctx.client.sessions.kill({ name: 'dev', session: 'main' });

  const record = await readImpByName(ctx.db, 'dev');

  expect(record?.lastActiveAt).toStrictEqual(new Date(Date.UTC(2026, 9, 9, 12) + 25_000));
});

test('it hides cached sessions once a probe confirms the VM is gone', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });

  const stream = await openExecStream(
    dialStubAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket),
    {
      argv: ['sh'],
      tty: true,
      session: 'work',
    },
  );

  ctx.stack.defer(() => {
    stream.close();
  });

  await ctx.client.sessions.list({ name: 'cedar' });

  ctx.fake.alive.clear();

  const sessions = await ctx.client.sessions.list({ name: 'cedar' });

  expect(sessions).toStrictEqual([]);
});

test('it keeps cached sessions while a turn has the VM', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });

  const stream = await openExecStream(
    dialStubAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket),
    {
      argv: ['sh'],
      tty: true,
      session: 'work',
    },
  );

  ctx.stack.defer(() => {
    stream.close();
  });

  const before = await ctx.client.sessions.list({ name: 'cedar' });

  const sessions = await ctx.imps.withImpId(imp.id, () =>
    ctx.client.sessions.list({ name: 'cedar' }),
  );

  expect(sessions).toStrictEqual(before);
});

test('it clears watchdog silence and saves newly seen sessions before idle sleep', async () => {
  const ctx = await setupTest({ customAgent: true, frozenClockMs: Date.UTC(2026, 1, 12) });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'reed' });
  const record = await readImpByName(ctx.db, imp.name);

  invariant(record);

  ctx.imps.watchdog.observe(record, false);
  ctx.advance(ctx.config.watchdogTimeoutS * 1000 + 1);
  ctx.fake.queue('agentReady', 'fail', 'fail');
  ctx.imps.watchdog.observe(record, false);

  await ctx.imps.watchdog.settle();

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const first = { available: true };
  const silenceAtSleep: (Date | null)[] = [];

  await startStubAgent(
    paths.vsockSocket,
    (socket, request) => {
      if (decodeMessageFrame(RequestSchema, request).op === 'activity' && first.available) {
        first.available = false;

        socket.end(
          encodeMessageFrame(FRAME_TYPES.response, ActivitySchema, {
            sessions: [
              {
                name: 'job',
                state: 'running',
                pid: 1,
                argv: ['sh'],
                attached: true,
                bootId: '5fcd72ac-5707-49c5-880a-30d23603ec2a',
              },
            ],
          }),
        );
      } else {
        if (decodeMessageFrame(RequestSchema, request).op === 'activity') {
          silenceAtSleep.push(ctx.imps.watchdog.readSilentSince(record));
        }

        socket.end();
      }
    },
    { stack: ctx.stack },
  );

  ctx.advance(ctx.config.idleTimeoutS * 1000 + 1);

  const reported = ctx.imps.watchdog.readSilentSince(record);

  await ctx.impd.idle.runCheck();

  const meta = await readSleepMeta(ctx.db, paths.impId);

  expect(reported).toBeInstanceOf(Date);
  expect(silenceAtSleep).toStrictEqual([null]);

  expect(meta?.sessions?.map((session) => [session.name, session.attached])).toStrictEqual([
    ['job', false],
  ]);
});
