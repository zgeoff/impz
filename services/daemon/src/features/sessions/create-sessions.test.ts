import { Database } from 'bun:sqlite';
import { expect, mock, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  ActivitySchema,
  FRAME_TYPES,
  RequestSchema,
  StartedSchema,
  decodeMessageFrame,
  encodeFrame,
  encodeJsonFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type { TestExec } from '@impz/testing';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { ignoreRejection, toSettledResult, toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createTempDir } from '@zgeoff/testing/fs';
import invariant from 'tiny-invariant';
import { toRefusalError } from '../../api/to-refusal-error';
import { readImpByName } from '../../core/rows/list-imps';
import { listColdBoots } from '../../core/state/list-cold-boots';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import {
  createGenerationLog,
  readGenerationMeta,
} from '../../drivers/session-logs/create-generation-log';
import { readSessionLogRange } from '../../drivers/session-logs/read-session-log-range';
import { openHostDatabase } from '../../impd/open-host-database';
import { CORE_MIGRATIONS, runMigrations } from '../../platform/db/run-migrations';
import { buildCredentialGoneRefusal } from '../../services/access/build-credential-gone-refusal';
import { withNamedImp } from '../../test-utils/core/with-named-imp';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { createUnmigratedDatabase } from '../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { dialStubAgent } from '../../test-utils/vm/dial-stub-agent';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import { openExecStream } from '../../vm/agent-client/exec-stream';
import { sendActivity } from '../../vm/agent-client/send-agent-request';
import { readVmIdentity, writeVmIdentity } from '../../vm/sleep/vm-identity';
import { getGenerationBounds } from './logs/get-generation-bounds';
import { buildStubGenerationLogGate } from './test-utils/build-stub-generation-log-gate';
import { seedSessionLogFolder } from './test-utils/seed-session-log-folder';

async function setupTest(
  options: Pick<
    TestImpdOptions,
    'frozenClockMs' | 'boundaries' | 'wrapDatabase' | 'onGuestRequest'
  > & {
    customAgent?: boolean;
  } = {},
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const runs: TestExec[] = [];
  const ended = Promise.withResolvers<number>();

  const guest = {
    exec: async (run: TestExec) => {
      runs.push(run);

      const code = await Promise.race([ended.promise, once(run.closed, 'abort').then(() => 0)]);

      return { code };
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

  const readLogFolders = () => {
    const root = join(harness.dataDir, 'session-logs');

    return existsSync(root) ? readdirSync(root).toSorted() : [];
  };

  const sweepLogs = () => {
    const loop = harness.impd.sessions?.loops[0];

    invariant(loop);

    return loop.run();
  };

  return Object.assign(harness, {
    writeOutput,
    endProgram: ended.resolve,
    stack,
    readLogFolders,
    sweepLogs,
  });
}

test("it removes an imp's session logs when the imp is destroyed", async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.18.0' });

  await startStubAgent(
    paths.vsockSocket,
    (socket, request, frames) => {
      if (frames.length !== 1) {
        return;
      }

      const isTap = decodeMessageFrame(RequestSchema, request).op === 'session.tap';

      socket.write(
        encodeMessageFrame(FRAME_TYPES.started, StartedSchema, {
          pid: 9,
          session: 'main',
          created: !isTap,
          output: {
            bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
            executionGeneration: 'c'.repeat(32),
            bufferStart: 0,
            end: 0,
            offset: 0,
            prelude: 0,
            log: true,
          },
        }),
      );
    },
    { stack: ctx.stack },
  );

  const stream = await ctx.imps.openExec('dev', {
    argv: ['sh'],
    tty: true,
    session: 'main',
    log: true,
  });

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: 'dev' });

    expect(logs).toHaveLength(1);
  });

  stream.close();

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  await ctx.sweepLogs();

  expect(ctx.readLogFolders()).toStrictEqual([]);
});

test.each([
  { outcome: 'fail', status: 'rejected' },
  { outcome: 'ok', status: 'fulfilled' },
] as const)(
  'it waits for a session log still closing after a $status stop before removing the imp folder',
  async (row) => {
    const gate = buildStubGenerationLogGate({ operation: 'finish', call: 1 });

    const ctx = await setupTest({
      customAgent: true,
      boundaries: { imps: { createLog: gate.createLog } },
    });

    await ctx.createTestImage('ubuntu');

    const imp = await ctx.imps.createImp({ name: 'dev' });

    const paths = buildTestVmPaths(ctx.dataDir, imp.id);
    const identity = readVmIdentity(paths);

    invariant(identity);
    writeVmIdentity(paths, { ...identity, agentVersion: '0.18.0' });

    const taps: string[] = [];

    await startStubAgent(
      paths.vsockSocket,
      (socket, request, frames) => {
        if (frames.length !== 1) {
          return;
        }

        const isTap = decodeMessageFrame(RequestSchema, request).op === 'session.tap';

        if (isTap) {
          taps.push('main');
        }

        socket.write(
          encodeMessageFrame(FRAME_TYPES.started, StartedSchema, {
            pid: 9,
            session: 'main',
            created: !isTap,
            output: {
              bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
              executionGeneration: 'c'.repeat(32),
              bufferStart: 0,
              end: 0,
              offset: 0,
              prelude: 0,
              log: true,
            },
          }),
        );
      },
      { stack: ctx.stack },
    );

    const stream = await ctx.imps.openExec('dev', {
      argv: ['sh'],
      tty: true,
      session: 'main',
      log: true,
    });

    // impd taps a session once its log is live, and a stop closes only a live log
    await waitFor(() => {
      expect(taps).toStrictEqual(['main']);
    });

    stream.close();

    onTestFinished(gate.release);

    ctx.fake.queue('stop', row.outcome);

    const [result] = await Promise.allSettled([withNamedImp(ctx.db, 'dev', ctx.imps.stopImp)]);

    expect(result?.status).toBe(row.status);

    await gate.reached;

    const destroying = withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

    // another imp's whole life: a destroy that does not wait has ended long before it does
    await ctx.imps.createImp({ name: 'other' });

    await withNamedImp(ctx.db, 'other', ctx.imps.destroyImp);

    const whileClosing = {
      destroy: Bun.peek.status(destroying),
      hasLogs: ctx.readLogFolders().length === 1,
    };

    gate.release();

    await destroying;

    expect(whileClosing).toStrictEqual({ destroy: 'pending', hasLogs: true });

    await ctx.sweepLogs();

    expect(ctx.readLogFolders()).toStrictEqual([]);
  },
);

test('it logs a previously removed generation when the imp returns under the same ID', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('ubuntu');

  const first = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, first.id);
  const firstIdentity = readVmIdentity(paths);

  invariant(firstIdentity);
  writeVmIdentity(paths, { ...firstIdentity, agentVersion: '0.18.0' });

  const firstAgent = await startStubAgent(
    paths.vsockSocket,
    (socket, request, frames) => {
      if (frames.length !== 1) {
        return;
      }

      const isTap = decodeMessageFrame(RequestSchema, request).op === 'session.tap';

      socket.write(
        encodeMessageFrame(FRAME_TYPES.started, StartedSchema, {
          pid: 9,
          session: 'main',
          created: !isTap,
          output: {
            bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
            executionGeneration: 'c'.repeat(32),
            bufferStart: 0,
            end: 0,
            offset: 0,
            prelude: 0,
            log: true,
          },
        }),
      );
    },
    { stack: ctx.stack },
  );

  const firstStream = await ctx.imps.openExec('dev', {
    argv: ['sh'],
    tty: true,
    session: 'main',
    log: true,
  });

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: 'dev' });

    expect(logs).toHaveLength(1);
  });

  const firstFolders = ctx.readLogFolders();

  await ctx.client.sessions.removeLog({
    name: 'dev',
    session: 'main',
    executionGeneration: 'c'.repeat(32),
  });

  firstStream.close();
  firstAgent.close();

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  await ctx.imps.createImp({ name: 'dev', id: first.id });

  const secondIdentity = readVmIdentity(paths);

  invariant(secondIdentity);
  writeVmIdentity(paths, { ...secondIdentity, agentVersion: '0.18.0' });

  await startStubAgent(
    paths.vsockSocket,
    (socket, request, frames) => {
      if (frames.length !== 1) {
        return;
      }

      const isTap = decodeMessageFrame(RequestSchema, request).op === 'session.tap';

      socket.write(
        encodeMessageFrame(FRAME_TYPES.started, StartedSchema, {
          pid: 9,
          session: 'main',
          created: !isTap,
          output: {
            bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
            executionGeneration: 'c'.repeat(32),
            bufferStart: 0,
            end: 0,
            offset: 0,
            prelude: 0,
            log: true,
          },
        }),
      );
    },
    { stack: ctx.stack },
  );

  const stream = await ctx.imps.openExec('dev', {
    argv: ['sh'],
    tty: true,
    session: 'main',
    log: true,
  });

  onTestFinished(stream.close);

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: 'dev' });

    expect(logs).toHaveLength(1);
  });

  const folders = ctx.readLogFolders();

  await ctx.sweepLogs();

  expect(ctx.readLogFolders()).toStrictEqual(
    folders.filter((folder) => !firstFolders.includes(folder)),
  );
});

test('it lists a running imp’s sessions from an agent from before output offsets', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const vsockPath = buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket;

  const agent = await startTestGuest(vsockPath, {
    lacksOffsets: true,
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
    expect(agent.readSession('job')?.isAttached).toBeFalse();
  });

  agent.exitProgram('job', { code: 137, signal: 9 });

  const sessions = await ctx.client.sessions.list({ name: 'dev' });

  expect(sessions).toStrictEqual([
    {
      name: 'job',
      pid: job.pid,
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
      pid: main.pid,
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

test('it lists a sleeping imp’s sessions without a wake after impd restarts', async () => {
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
  await ctx.restartImpd();

  const sessions = await ctx.client.sessions.list({ name: 'dev' });
  const got = await ctx.client.imps.get({ name: 'dev' });

  expect(sessions.map((session) => [session.name, session.attached])).toStrictEqual([
    ['main', false],
  ]);

  expect(got.state).toBe('sleeping');
  expect(got.sessions).toBe(1);
  expect(ctx.fake.wakes).toStrictEqual([]);
});

test('it keeps the sleeping session count in snapshots and imp change events', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });
  const stream = await ctx.imps.openExec(imp.name, { argv: ['sh'], tty: true, session: 'work' });

  stream.close();

  const before = await ctx.client.events.snapshot();

  const cursor = before.position;

  await ctx.client.imps.sleep({ name: imp.name });

  const snapshot = await ctx.client.events.snapshot();
  const changed = await ctx.client.events.list({ after: cursor.after, logID: cursor.logID });

  const sleeping = expect.objectContaining({ id: imp.id, state: 'sleeping', sessions: 1 });

  expect({ snapshot: snapshot.imps, changed: changed.events }).toStrictEqual({
    snapshot: [sleeping],
    changed: expect.arrayContaining([expect.objectContaining({ imp: sleeping })]),
  });

  const second = await ctx.imps.openExec(imp.name, { argv: ['sh'], tty: true, session: 'other' });

  second.close();

  await ctx.client.imps.sleep({ name: imp.name });

  const replay = await ctx.client.events.list({ after: cursor.after, logID: cursor.logID });

  const counts = replay.events.flatMap((event) =>
    'imp' in event && event.imp.id === imp.id && event.imp.state === 'sleeping'
      ? [event.imp.sessions]
      : [],
  );

  expect(counts).toStrictEqual([undefined, 2]);
});

test.each([
  { time: 'later', nextSleepOffsetMs: 1000, reportsBootID: true },
  { time: 'at the same clock time', nextSleepOffsetMs: 0, reportsBootID: true },
  {
    time: 'at the same clock time after a boot without an ID',
    nextSleepOffsetMs: 0,
    reportsBootID: false,
  },
])(
  'it keeps a cold boot’s sleeping session count out of earlier events when it sleeps $time',
  async (row) => {
    const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 0, 1) });

    await ctx.createTestImage('base');

    const imp = await createReadyImp(ctx.client, { name: 'cedar' });
    const previous = await ctx.imps.openExec(imp.name, { argv: ['sh'], tty: true, session: 'old' });

    previous.close();

    const before = await ctx.client.events.snapshot();

    const cursor = before.position;

    await ctx.client.imps.sleep({ name: imp.name });

    const first = await readImpByName(ctx.db, imp.name);
    const [firstBoot] = await listColdBoots(ctx.db, imp.id);
    const firstView = await ctx.client.imps.get({ name: imp.name });

    invariant(first?.sleptAt && firstBoot);

    await ctx.client.imps.stop({ name: imp.name });

    ctx.fake.setGuestBootId(row.reportsBootID);

    const work = await ctx.imps.openExec(imp.name, { argv: ['sh'], tty: true, session: 'work' });
    const other = await ctx.imps.openExec(imp.name, { argv: ['sh'], tty: true, session: 'other' });

    work.close();
    other.close();
    ctx.setClock(first.sleptAt.getTime() + row.nextSleepOffsetMs);

    await ctx.client.imps.sleep({ name: imp.name });

    const second = await readImpByName(ctx.db, imp.name);
    const [secondBoot] = await listColdBoots(ctx.db, imp.id);
    const current = await ctx.client.imps.get({ name: imp.name });
    const list = await ctx.client.imps.list();
    const snapshot = await ctx.client.events.snapshot();
    const replay = await ctx.client.events.list({ after: cursor.after, logID: cursor.logID });

    const views = replay.events.flatMap((event) =>
      event.ev === 'ImpChanged' && event.reason === 'slept' && event.imp.id === imp.id
        ? [event.imp]
        : [],
    );

    invariant(second?.sleptAt && secondBoot);

    const sleeping = expect.objectContaining({ id: imp.id, sessions: 2 });

    expect({
      sleepOffsetMs: second.sleptAt.getTime() - first.sleptAt.getTime(),
      bootChanged: firstBoot.bootID !== secondBoot.bootID,
      wakeCounts: [first.wakeCount, second.wakeCount],
      firstCount: firstView.sessions,
      currentCount: current.sessions,
      listed: list,
      snapshot: snapshot.imps,
      replay: views.map((view) => view.sessions),
    }).toStrictEqual({
      sleepOffsetMs: row.nextSleepOffsetMs,
      bootChanged: row.reportsBootID,
      wakeCounts: [0, 0],
      firstCount: 1,
      currentCount: 2,
      listed: expect.arrayContaining([sleeping]),
      snapshot: [sleeping],
      replay: [undefined, 2],
    });
  },
);

test.each([
  { reply: 'silent', payload: null, olderRow: false, count: undefined },
  { reply: 'silent after an old saved row', payload: null, olderRow: true, count: undefined },
  { reply: 'missing its list', payload: {}, olderRow: false, count: undefined },
  {
    reply: 'missing its list after an old saved row',
    payload: {},
    olderRow: true,
    count: undefined,
  },
  { reply: 'explicitly empty', payload: { sessions: [] }, olderRow: false, count: 0 },
])('it keeps observations within their VM when a same-clock sleeper is $reply', async (row) => {
  const ctx = await setupTest({ customAgent: true, frozenClockMs: Date.UTC(2026, 0, 1) });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const firstAgent = await startTestGuest(paths.vsockSocket, { stack: ctx.stack });

  const previous = await openExecStream(dialStubAgent(paths.vsockSocket), {
    argv: ['sh'],
    tty: true,
    session: 'old',
  });

  previous.close();

  const before = await ctx.client.events.snapshot();

  const cursor = before.position;

  await ctx.client.imps.sleep({ name: imp.name });

  const first = await readImpByName(ctx.db, imp.name);
  const [boot] = await listColdBoots(ctx.db, imp.id);

  invariant(first?.sleptAt && boot);

  await runSql(
    ctx.db,
    "UPDATE saved_sessions SET run = json_extract(run, '$[0]') WHERE imp_id = ? AND ? = 1",
    [imp.id, Number(row.olderRow)],
  );

  const firstSessions = await ctx.client.sessions.list({ name: imp.name });

  const priorCapture = await ctx.db
    .selectFrom('saved_sessions')
    .selectAll()
    .executeTakeFirstOrThrow();

  await ctx.client.imps.stop({ name: imp.name });

  firstAgent.close();

  const stopped = await ctx.client.imps.get({ name: imp.name });
  const stoppedSessions = await ctx.client.sessions.list({ name: imp.name });

  ctx.fake.setGuestBootId(false);

  await ctx.client.imps.wake({ name: imp.name });

  await startStubAgent(
    paths.vsockSocket,
    (socket, request) => {
      if (decodeMessageFrame(RequestSchema, request).op === 'activity' && row.payload !== null) {
        socket.end(encodeJsonFrame(FRAME_TYPES.response, row.payload));
      } else {
        socket.end();
      }
    },
    { stack: ctx.stack },
  );

  const runningSessions = await ctx.client.sessions.list({ name: imp.name });
  const running = await ctx.client.imps.get({ name: imp.name });

  ctx.setClock(first.sleptAt.getTime());

  await ctx.client.imps.sleep({ name: imp.name });
  await ctx.restartImpd();

  const second = await readImpByName(ctx.db, imp.name);
  const [lastBoot] = await listColdBoots(ctx.db, imp.id);
  const current = await ctx.client.imps.get({ name: imp.name });
  const all = await ctx.client.imps.list();

  const listed = all.find((view) => view.id === imp.id);

  const currentSessions = await ctx.client.sessions.list({ name: imp.name });

  const savedCapture = await ctx.db
    .selectFrom('saved_sessions')
    .selectAll()
    .executeTakeFirstOrThrow();

  const events = await ctx.client.events.list({ after: cursor.after, logID: cursor.logID });

  const changes = events.events.flatMap((event) =>
    event.ev === 'ImpChanged' &&
    event.imp.id === imp.id &&
    (event.imp.state === 'sleeping' || event.imp.state === 'stopped')
      ? [[event.imp.state, event.imp.sessions]]
      : [],
  );

  expect({
    sameSleepTime: second?.sleptAt,
    knownBoot: lastBoot?.bootID,
    wakeCounts: [first.wakeCount, second?.wakeCount],
    first: firstSessions.map((session) => session.name),
    stopped: [stopped.sessions, stoppedSessions],
    running: [running.sessions, runningSessions],
    current: [current.state, current.sessions, listed?.sessions, currentSessions],
    retainedCapture: savedCapture.run === priorCapture.run,
    changes,
  }).toStrictEqual({
    sameSleepTime: first.sleptAt,
    knownBoot: boot.bootID,
    wakeCounts: [0, 0],
    first: ['old'],
    stopped: [0, []],
    running: [row.count, []],
    current: ['sleeping', row.count, row.count, []],
    retainedCapture: row.count === undefined,
    changes: [
      ['sleeping', undefined],
      ['stopped', 0],
      ['sleeping', row.count],
    ],
  });
});

test('it leaves a historical count out when the event has only a guest boot ID', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });
  const stream = await ctx.imps.openExec(imp.name, { argv: ['sh'], tty: true, session: 'work' });

  stream.close();

  const before = await ctx.client.events.snapshot();

  const cursor = before.position;

  await ctx.client.imps.sleep({ name: imp.name });

  await runSql(
    ctx.db,
    `UPDATE events SET payload = json_set(json_remove(payload, '$.imp.sleepVMID'),
        '$.imp.sleepBootID', 'previous-guest-boot')
     WHERE target_id = ? AND kind = 'ImpChanged' AND json_extract(payload, '$.reason') = 'slept'`,
    [imp.id],
  );

  const replay = await ctx.client.events.list({ after: cursor.after, logID: cursor.logID });

  const slept = replay.events.find(
    (event) => event.ev === 'ImpChanged' && event.reason === 'slept',
  );

  const current = await ctx.client.imps.get({ name: imp.name });

  invariant(slept?.ev === 'ImpChanged');

  expect({
    state: slept.imp.state,
    replayed: slept.imp.sessions,
    current: current.sessions,
  }).toStrictEqual({
    state: 'sleeping',
    replayed: undefined,
    current: 1,
  });
});

test.each([{ label: 'run only' }, { label: 'run and VM' }])(
  'it reads an older saved list with $label when the active memory corroborates it',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    const imp = await createReadyImp(ctx.client, { name: 'cedar' });
    const stream = await ctx.imps.openExec(imp.name, { argv: ['sh'], tty: true, session: 'work' });

    stream.close();

    const before = await ctx.client.events.snapshot();

    const cursor = before.position;

    await ctx.client.imps.sleep({ name: imp.name });

    await runSql(
      ctx.db,
      `UPDATE saved_sessions SET run = CASE WHEN ? = 'run only'
          THEN json_extract(run, '$[0]') ELSE json_remove(run, '$[2]') END WHERE imp_id = ?`,
      [row.label, imp.id],
    );

    const view = await ctx.client.imps.get({ name: imp.name });
    const sessions = await ctx.client.sessions.list({ name: imp.name });
    const replay = await ctx.client.events.list({ after: cursor.after, logID: cursor.logID });

    const slept = replay.events.find(
      (event) => event.ev === 'ImpChanged' && event.reason === 'slept',
    );

    invariant(slept?.ev === 'ImpChanged');

    expect({
      count: view.sessions,
      names: sessions.map((session) => session.name),
      replayed: slept.imp.sessions,
    }).toStrictEqual({ count: 1, names: ['work'], replayed: undefined });
  },
);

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

test('it refuses a kill whose token was removed while it waited for the imp', async () => {
  const requests: string[] = [];

  const ctx = await setupTest({
    onGuestRequest: (request) => {
      requests.push(request.op);
    },
  });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const token = await ctx.client.tokens.create({ name: 'worker', scope: 'exec' });

  await ctx.client.imps.sleep({ name: 'dev' });

  requests.length = 0;

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.imps.withImpId(imp.id, () => held.promise);
  const worker = ctx.buildClient(token.secret);
  const outcome = toSettledResult(worker.sessions.kill({ name: 'dev', session: 'main' }));

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
  });

  await ctx.client.tokens.remove({ name: 'worker' });

  held.resolve();

  await holding;

  const settled = await outcome;

  expect({ settled, requests, wakes: ctx.fake.wakes }).toMatchObject({
    settled: { status: 'rejected', reason: { code: 'UNAUTHORIZED' } },
    requests: [],
    wakes: [],
  });
});

test.each([
  { rights: 'exec grant', reads: 'web', code: 'FORBIDDEN' },
  { rights: 'sight', reads: 'none', code: 'NOT_FOUND' },
])(
  'it answers $code to a kill when the imp leaves the token’s $rights while the call waits for it',
  async (row) => {
    const requests: string[] = [];

    const ctx = await setupTest({
      onGuestRequest: (request) => {
        requests.push(request.op);
      },
    });

    await ctx.createTestImage('base');

    const imp = await createReadyImp(ctx.client, {
      name: 'dev',
      labels: { team: 'web', site: 'web' },
    });

    const token = await ctx.client.tokens.create({
      name: 'worker',
      grants: [
        { scope: 'exec', on: { labels: { team: 'web' } } },
        { scope: 'read', on: { labels: { site: row.reads } } },
      ],
    });

    await ctx.client.imps.sleep({ name: 'dev' });

    requests.length = 0;

    const held = Promise.withResolvers<void>();

    onTestFinished(() => {
      held.resolve();
    });

    const holding = ctx.imps.withImpId(imp.id, () => held.promise);

    // ahead of the kill in the queue, so the labels change while the kill waits
    const relabelling = ctx.client.imps.update({ name: 'dev', labels: { site: 'web' } });

    await waitFor(() => {
      expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
    });

    const worker = ctx.buildClient(token.secret);
    const outcome = toSettledResult(worker.sessions.kill({ name: 'dev', session: 'main' }));

    await waitFor(() => {
      expect(ctx.imps.countTurnQueue(imp.id)).toBe(3);
    });

    held.resolve();

    await holding;
    await relabelling;

    const settled = await outcome;

    expect({ settled, requests, wakes: ctx.fake.wakes }).toMatchObject({
      settled: { status: 'rejected', reason: { code: row.code } },
      requests: [],
      wakes: [],
    });
  },
);

test.each([
  {
    loss: 'token is removed',
    code: 'UNAUTHORIZED',
    lose: (ctx: Awaited<ReturnType<typeof setupTest>>): Promise<unknown> =>
      ctx.client.tokens.remove({ name: 'worker' }),
  },
  {
    loss: 'token loses its exec right alone',
    code: 'FORBIDDEN',
    lose: (ctx: Awaited<ReturnType<typeof setupTest>>, id: string): Promise<unknown> =>
      ctx.impd.tableCore.transact((trx) =>
        ctx.impd.tableCore.imps.writeImp(
          trx,
          { id: toTagged<ImpID>(id), by: 'impd' },
          { labels: { site: 'web' } },
        ),
      ),
  },
])('it answers $code to a kill and ends nothing when its $loss during the wake', async (row) => {
  const kills: unknown[] = [];

  const ctx = await setupTest({
    onGuestRequest: (request) => {
      if (request.op === 'session.kill') {
        kills.push(request);
      }
    },
  });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, {
    name: 'dev',
    labels: { team: 'web', site: 'web' },
  });

  const token = await ctx.client.tokens.create({
    name: 'worker',
    grants: [
      { scope: 'exec', on: { labels: { team: 'web' } } },
      { scope: 'read', on: { labels: { site: 'web' } } },
    ],
  });

  await ctx.client.imps.sleep({ name: 'dev' });

  const wake = ctx.fake.hold('wake');

  onTestFinished(wake.release);

  const worker = ctx.buildClient(token.secret);
  const outcome = toSettledResult(worker.sessions.kill({ name: 'dev', session: 'main' }));

  await wake.reached;

  await row.lose(ctx, imp.id);

  wake.release();

  const settled = await outcome;

  expect({
    settled,
    kills,
    wakes: ctx.fake.wakes.length,
    uses: ctx.imps.tracker.count(imp.id, 'exec'),
  }).toMatchObject({
    settled: { status: 'rejected', reason: { code: row.code } },
    kills: [],
    wakes: 1,
    uses: 0,
  });
});

test('it refuses a kill on an agent from before sessions as AGENT_OUTDATED', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    lacks: ['session.kill'],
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
    bootID: output.bootID,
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
    bootID: output.bootID,
    end: 4096,
    endObservedAt: new Date(Date.UTC(2026, 0, 1) + 60_000),
  });
});

test('#removeSessionLogs refuses a caller whose guard fails once the imp is read', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const sessions = ctx.impd.sessions;

  invariant(sessions);

  const removing = sessions.removeSessionLogs(
    { name: imp.name },
    {
      impID: toTagged<ImpID>(imp.id),
      by: () => Promise.reject(toRefusalError(buildCredentialGoneRefusal())),
    },
  );

  await expect(removing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
});

test('#removeSessionLogs runs its guard after it finds the imp, so an unknown imp is not found', async () => {
  const ctx = await setupTest();

  const guard = mock(() => Promise.reject(toRefusalError(buildCredentialGoneRefusal())));
  const sessions = ctx.impd.sessions;

  invariant(sessions);

  const removing = await sessions.removeSessionLogs(
    { name: 'nobody' },
    {
      impID: toTagged<ImpID>('nobody'),
      by: guard,
    },
  );

  expect(removing).toMatchObject({ code: 'NOT_FOUND' });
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

  const reconciled = await ctx.client.imps.get({ name: 'cedar' });

  expect(reconciled.sessions).toBe(0);
});

test('it discards an in-flight session reply once another list confirms the VM is gone', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const received = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();

  ctx.stack.defer(() => {
    released.resolve();
  });

  await startStubAgent(
    paths.vsockSocket,
    (socket, request) => {
      if (decodeMessageFrame(RequestSchema, request).op !== 'activity') {
        socket.end();

        return;
      }

      received.resolve();

      ignoreRejection(
        released.promise.then(() =>
          socket.end(
            encodeMessageFrame(FRAME_TYPES.response, ActivitySchema, {
              sessions: [{ name: 'work', state: 'running', pid: 9, argv: ['sh'] }],
            }),
          ),
        ),
        'releases the delayed activity response',
      );
    },
    { stack: ctx.stack },
  );

  const inFlight = ctx.client.sessions.list({ name: imp.name });

  await received.promise;

  ctx.fake.alive.clear();

  const confirmed = await ctx.client.sessions.list({ name: imp.name });
  const row = await readImpByName(ctx.db, imp.name);

  released.resolve();

  expect({ confirmed, state: row?.state, delayed: await inFlight }).toStrictEqual({
    confirmed: [],
    state: 'running',
    delayed: [],
  });
});

test('it saves no list when another feature refuses the sleep', async () => {
  const ctx = await setupTest({
    boundaries: {
      stopParts: [
        {
          name: 'test-refusal',
          hookCodes: { stop: ['PRECONDITION_FAILED'] },
          hooks: {
            beforeStop: () => Promise.resolve(buildRefused('PRECONDITION_FAILED', 'Sleep refused')),
          },
        },
      ],
    },
  });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });

  await expect(ctx.client.imps.sleep({ name: imp.name })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });

  const stored = await ctx.db.selectFrom('saved_sessions').selectAll().execute();

  expect(stored).toStrictEqual([]);
});

test('it discards the captured list when the snapshot fails before the sleep commit', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });
  const stream = await ctx.imps.openExec(imp.name, { argv: ['sh'], tty: true, session: 'work' });

  stream.close();
  ctx.fake.queue('sleep', 'fail');

  await expect(ctx.client.imps.sleep({ name: imp.name })).rejects.toThrow();

  const stored = await ctx.db.selectFrom('saved_sessions').selectAll().execute();

  expect(stored).toStrictEqual([]);
});

test.each([
  { moment: 'before-commit', cutState: 'running', rows: 0, names: [] },
  { moment: 'after-commit', cutState: 'sleeping', rows: 1, names: ['work'] },
] as const)('it recovers the list and sleep together after interruption $moment', async (row) => {
  const killer = buildOperationKiller({
    moment: row.moment,
    stopAt: 1,
    step: { kind: 'vm.forced-sleep', name: 'commitMemory' },
  });

  const ctx = await setupTest({ wrapDatabase: killer.wrap });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });
  const stream = await ctx.imps.openExec(imp.name, { argv: ['sh'], tty: true, session: 'work' });

  stream.close();

  const sleeping = ctx.client.imps.sleep({ name: imp.name, force: true });

  ignoreRejection(sleeping, 'the process was stopped at the sleep commit');

  await Promise.race([killer.stopped, sleeping]);

  const cut = await readImpByName(ctx.db, imp.name);
  const snapshots = await ctx.db.selectFrom('saved_sessions').selectAll().execute();

  await ctx.restartImpd();

  const view = await ctx.client.imps.get({ name: imp.name });
  const sessions = await ctx.client.sessions.list({ name: imp.name });

  expect({
    cut: cut?.state,
    rows: snapshots.length,
    recovered: view.state,
    names: sessions.map((session) => session.name),
  }).toStrictEqual({
    cut: row.cutState,
    rows: row.rows,
    recovered: 'sleeping',
    names: [...row.names],
  });
});

test.each([
  { call: 'sleep', state: 'sleeping' },
  { call: 'stop', state: 'stopped' },
] as const)('it saves the last output before a $call and reads it without a wake', async (row) => {
  const lastWords = { areDue: false };

  const ctx = await setupTest({
    onGuestRequest: (request) => {
      if (request.op === 'activity' && lastWords.areDue) {
        lastWords.areDue = false;

        ctx.writeOutput('last');
      }
    },
  });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });

  const stream = await ctx.imps.openExec(imp.name, {
    argv: ['sh'],
    tty: true,
    session: 'work',
    log: true,
  });

  invariant(stream.output?.continuity === 'offsets');

  const executionGeneration = stream.output.executionGeneration;

  stream.close();

  lastWords.areDue = true;

  await ctx.client.imps[row.call]({ name: imp.name });

  const read = await ctx.client.sessions.readLog({
    name: imp.name,
    session: 'work',
    executionGeneration,
    from: 0,
  });

  const view = await ctx.client.imps.get({ name: imp.name });
  const data = await read.data.text();

  expect({ data, logEnd: read.log.logEnd, state: view.state }).toStrictEqual({
    data: 'last',
    logEnd: 4,
    state: row.state,
  });
});

test('it writes the end of a log whose imp stopped just before impd does', async () => {
  const gate = buildQueryGate('session_log_folders');

  const ctx = await setupTest({ wrapDatabase: gate.wrap });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });

  const executionGeneration = 'a'.repeat(32);

  const folder = await seedSessionLogFolder(ctx.db, { dataDir: ctx.dataDir, impID: imp.id });

  const directory = join(folder, executionGeneration);

  const log = await createGenerationLog(
    {
      directory,
      segmentBytes: 100,
      maxBytes: 200,
      now: ctx.now,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
    },
    { session: 'work', executionGeneration, bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11' },
  );

  log.abandon();
  gate.arm();

  await ctx.client.imps.stop({ name: imp.name });

  await gate.reached;

  const closing = ctx.impd.sessions?.close();

  gate.release();

  await closing;

  expect(readGenerationMeta(directory)?.state).toBe('ended');
});

test('it catches up an existing log after a move claims the imp', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });
  const record = await readImpByName(ctx.db, imp.name);

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const executionGeneration = 'a'.repeat(32);
  const bootId = '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11';

  const directory = await seedSessionLogFolder(ctx.db, { dataDir: ctx.dataDir, impID: imp.id });

  const log = await createGenerationLog(
    {
      directory: join(directory, executionGeneration),
      segmentBytes: 100,
      maxBytes: 200,
      now: ctx.now,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
    },
    { session: 'work', executionGeneration, bootId },
  );

  ctx.stack.defer(log.abandon);

  await log.append(new TextEncoder().encode('before'));
  await log.commit();

  log.abandon();

  const taps: (number | undefined)[] = [];

  await startStubAgent(
    paths.vsockSocket,
    (socket, request, frames) => {
      if (frames.length > 1) {
        return;
      }

      const parsed = decodeMessageFrame(RequestSchema, request);

      if (parsed.op === 'activity') {
        socket.end(
          encodeMessageFrame(FRAME_TYPES.response, ActivitySchema, {
            sessions: [
              {
                name: 'work',
                state: 'running',
                pid: 9,
                argv: ['sh'],
                executionGeneration,
                bootId,
                end: 10,
                log: true,
              },
              {
                name: 'new',
                state: 'running',
                pid: 10,
                argv: ['sh'],
                executionGeneration: 'b'.repeat(32),
                bootId,
                end: 1,
                log: true,
              },
            ],
          }),
        );
      } else if (parsed.op === 'session.tap') {
        taps.push(parsed.resumeFrom?.offset);

        socket.write(
          encodeMessageFrame(FRAME_TYPES.started, StartedSchema, {
            pid: 9,
            session: 'work',
            output: {
              executionGeneration,
              bootId,
              bufferStart: 0,
              end: 10,
              offset: 6,
              prelude: 4,
              log: true,
            },
          }),
        );

        socket.write(encodeFrame(FRAME_TYPES.stdout, new TextEncoder().encode('last')));
      }
    },
    { stack: ctx.stack },
  );

  await updateImpMove(ctx.db, imp.id, 'sending');

  const sessions = ctx.impd.sessions;

  invariant(sessions && record?.vmId !== null && record?.vmId !== undefined);

  const dial = dialStubAgent(paths.vsockSocket);

  await sessions.hooks.beforeStop(
    imp,
    {
      to: 'stopped',
      how: 'asked',
      guest: { vmId: record.vmId, dial: () => dial.connect(1024) },
    },
    new AbortController().signal,
  );

  const read = await readSessionLogRange(directory, () => null, {
    session: 'work',
    executionGeneration,
    from: 6,
  });

  invariant(!isRefused(read));

  const output = new TextDecoder().decode(read.data);

  expect({ taps, output, end: getGenerationBounds(read.meta).logEnd }).toStrictEqual({
    taps: [6],
    output: 'last',
    end: 10,
  });

  expect(readdirSync(directory)).toStrictEqual([executionGeneration]);
});

test('it repairs a legacy log count before a restarted daemon serves the log', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });

  await ctx.client.imps.sleep({ name: imp.name });

  const executionGeneration = 'a'.repeat(32);
  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const directory = join(paths.sessionLogsDir, executionGeneration);

  const log = await createGenerationLog(
    {
      directory,
      segmentBytes: 100,
      maxBytes: 200,
      now: () => 1000,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
    },
    { session: 'work', executionGeneration, bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11' },
  );

  await log.append(new TextEncoder().encode('counted'));
  await log.commit();

  log.abandon();

  appendFileSync(join(directory, '0.seg'), 'uncounted');

  await seedSessionLogFolder(ctx.db, {
    dataDir: ctx.dataDir,
    impID: imp.id,
    legacyFolder: 'b'.repeat(32),
  });

  await ctx.restartImpd();

  const read = await ctx.client.sessions.readLog({
    name: imp.name,
    session: 'work',
    executionGeneration,
    from: 0,
  });

  const data = await read.data.text();

  const segment = join(ctx.dataDir, 'session-logs', 'b'.repeat(32), executionGeneration, '0.seg');

  expect({
    data,
    logEnd: read.log.logEnd,
    state: read.log.state,
    folders: ctx.readLogFolders(),
    segment: readFileSync(segment, 'utf8'),
  }).toStrictEqual({
    data: 'counted',
    logEnd: 7,
    state: 'live',
    folders: ['b'.repeat(32)],
    segment: 'counted',
  });
});

test('it keeps log bytes through an 086 restore, 087 readoption and undo', async () => {
  const directory = createTempDir('imp-session-rollback-').path;
  const predecessor = join(directory, 'old.sqlite');
  const upgraded = join(directory, 'upgrade.sqlite');
  const undo = join(directory, 'undo.sqlite');
  const dataDir = join(directory, 'data');

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const start = async (file: string) => {
    const instance = stack.use(new AsyncDisposableStack());

    const ctx = await startTestImpd(instance, {
      dataDir,
      guest: {},
      openDatabase: (now) => openHostDatabase(new Database(file), now),
    });

    return { ctx, stop: () => instance.disposeAsync() };
  };

  const migrations086 = Object.fromEntries(
    Object.entries(CORE_MIGRATIONS).filter(([name]) => name <= '086_add_image_file_metadata'),
  );

  const old = createUnmigratedDatabase(predecessor);

  await runMigrations(old, migrations086);

  await runSql(
    old,
    `INSERT INTO imps (id, name, state, vcpus, memory_mib, slot, ip, created_at, last_active_at)
    VALUES ('old', 'cedar', 'stopped', 1, 512, 2, '172.24.0.2', 1, 1)`,
  );

  const executionGeneration = 'a'.repeat(32);
  const legacy = buildTestVmPaths(dataDir, 'old').sessionLogsDir;

  const log = await createGenerationLog(
    {
      directory: join(legacy, executionGeneration),
      segmentBytes: 100,
      maxBytes: 200,
      now: Date.now,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
    },
    { session: 'work', executionGeneration, bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11' },
  );

  stack.defer(log.abandon);

  await log.append(new TextEncoder().encode('before upgrade'));
  await log.commit();

  log.abandon();

  const schema = await runSql(
    old,
    "SELECT name FROM sqlite_schema WHERE name IN ('saved_sessions','session_log_folders','image_file_metadata') ORDER BY name",
  );

  const historySql = "SELECT name FROM kysely_migration WHERE name >= '086' ORDER BY name";

  const history = await runSql(old, historySql);

  await runSql(old, 'VACUUM INTO ?', [upgraded]);

  await old.destroy();

  const first = await start(upgraded);
  const upgradedHistory = await runSql(first.ctx.db, historySql);

  const folder = await first.ctx.db
    .selectFrom('session_log_folders')
    .selectAll()
    .executeTakeFirstOrThrow();

  await runSql(first.ctx.db, 'VACUUM INTO ?', [undo]);

  await first.stop();

  const rollback = createUnmigratedDatabase(predecessor);

  await runMigrations(rollback, migrations086);

  const rolledBack = await readImpByName(rollback, 'cedar');

  const request = { session: 'work', executionGeneration, from: 0 };

  const oldRead = await readSessionLogRange(legacy, () => null, request);

  invariant(!isRefused(oldRead));

  const legacyOutput = new TextDecoder().decode(oldRead.data);

  await rollback.destroy();

  const again = await start(predecessor);

  const after = await again.ctx.db
    .selectFrom('session_log_folders')
    .selectAll()
    .executeTakeFirstOrThrow();

  const repeated = await again.ctx.client.sessions.readLog({ name: 'cedar', ...request });
  const repeatedOutput = await repeated.data.text();

  await again.stop();

  const restored = await start(undo);
  const restoredLog = await restored.ctx.client.sessions.readLog({ name: 'cedar', ...request });

  expect({
    history,
    upgradedHistory,
    schema,
    legacyOutput,
    repeatedOutput,
    restoredOutput: await restoredLog.data.text(),
    originalFolder: folder.folder,
    readoptedFolder: after.folder,
    rolledBackID: rolledBack?.id,
  }).toStrictEqual({
    history: [{ name: '086_add_image_file_metadata' }],
    upgradedHistory: [
      { name: '086_add_image_file_metadata' },
      { name: '087_add_session_storage' },
      { name: '088_add_backup_and_watchdog_files' },
      { name: '089_add_guest_services' },
      { name: '090_claim_image_builders' },
      { name: '091_give_images_rows' },
      { name: '093_add_event_positions' },
      { name: '094_add_broker_audit_owner_labels' },
      { name: '095_add_ended_sessions' },
      { name: '096_give_checkpoints_holds' },
      { name: '097_add_egress_policies' },
      { name: '098_add_owed_flushes' },
      { name: '099_move_exposure_to_its_own_table' },
      { name: '100_move_prepared_sessions' },
      { name: '101_add_move_tickets' },
      { name: '102_add_broker_trust' },
      { name: '103_drop_artifact_views' },
      { name: '104_drop_unread_data' },
    ],
    schema: [{ name: 'image_file_metadata' }],
    legacyOutput: 'before upgrade',
    repeatedOutput: 'before upgrade',
    restoredOutput: 'before upgrade',
    originalFolder: expect.stringMatching(/^[0-9a-f]{32}$/u),
    readoptedFolder: folder.folder,
    rolledBackID: 'old',
  });
});

test('it ends an asleep imp’s logs when the imp stops without waiting for a sweep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });

  const stream = await ctx.imps.openExec(imp.name, {
    argv: ['sh'],
    tty: true,
    session: 'work',
    log: true,
  });

  stream.close();
  ctx.writeOutput('last');

  await ctx.client.imps.sleep({ name: imp.name });
  await ctx.client.imps.stop({ name: imp.name });

  await waitFor(async () => {
    const logs = await ctx.client.sessions.logs({ name: imp.name });

    expect(logs.map((log) => ({ state: log.state, logEnd: log.logEnd }))).toStrictEqual([
      { state: 'ended', logEnd: 4 },
    ]);
  });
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

test('it lists what it saw last while the guest gives no answer', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });

  const guest = { answers: true };

  await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket) => {
      if (guest.answers) {
        socket.end(
          encodeMessageFrame(FRAME_TYPES.response, ActivitySchema, {
            sessions: [
              { name: 'work', state: 'running', pid: 9, argv: ['sh'], cols: 80, rows: 24 },
            ],
          }),
        );
      }
    },
    { stack: ctx.stack },
  );

  const seen = await ctx.client.sessions.list({ name: 'cedar' });

  guest.answers = false;

  const sessions = await ctx.client.sessions.list({ name: 'cedar' });

  expect(sessions.map((session) => session.name)).toStrictEqual(['work']);
  expect(sessions).toStrictEqual(seen);
});

test.each([
  { call: 'sleep', state: 'sleeping' },
  { call: 'stop', state: 'stopped' },
] as const)('it lets a $call finish while the guest gives no answer', async (row) => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });

  const agent = await startStubAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, () => {}, {
    stack: ctx.stack,
  });

  await ctx.client.imps[row.call]({ name: 'cedar' });

  const view = await ctx.client.imps.get({ name: 'cedar' });

  const ops = agent.received.map((frame) => decodeMessageFrame(RequestSchema, frame).op);

  expect({ state: view.state, ops }).toStrictEqual({
    state: row.state,
    ops: expect.toIncludeAllMembers(['activity']),
  });
});

test('it answers NOT_FOUND for the sessions and logs of an imp that a claim hides', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });

  const stream = await ctx.imps.openExec('cedar', {
    argv: ['sh'],
    tty: true,
    session: 'work',
    log: true,
  });

  stream.close();
  ctx.writeOutput('hidden');

  const executionGeneration = await waitFor(async () => {
    const [log] = await ctx.client.sessions.logs({ name: 'cedar' });

    invariant(log?.logEnd === 6);

    return log.executionGeneration;
  });

  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });

  await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const claimed = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token: owner.buildToken('work-item'),
        ownerMay: 'keep',
        isHidden: true,
        refusal: buildRefused('MOVING', 'Held by another operation.', { retryAfterS: 30 }),
      }),
    );

    invariant(!isRefused(claimed));
  });

  const replies = await Promise.allSettled([
    ctx.client.sessions.list({ name: 'cedar' }),
    ctx.client.sessions.logs({ name: 'cedar' }),
    ctx.client.sessions.kill({ name: 'cedar', session: 'work' }),
    ctx.client.sessions.readLog({
      name: 'cedar',
      session: 'work',
      executionGeneration,
      from: 0,
    }),
    ctx.client.sessions.removeLog({ name: 'cedar', session: 'work', executionGeneration }),
  ]);

  const refusal = {
    status: 'rejected',
    reason: { code: 'NOT_FOUND', data: { kind: 'imp', name: 'cedar' } },
  };

  expect(replies).toMatchObject([refusal, refusal, refusal, refusal, refusal]);
});

test('it starts a log for a session that ended before the next look at its guest', async () => {
  const requests: string[] = [];

  const ctx = await setupTest({
    onGuestRequest: (request) => {
      requests.push(request.op);
    },
  });

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'cedar' });

  requests.length = 0;

  const stream = await ctx.imps.openExec('cedar', {
    argv: ['sh'],
    tty: true,
    session: 'work',
    log: true,
  });

  ctx.stack.defer(() => {
    stream.close();
  });

  ctx.writeOutput('all of it');
  ctx.endProgram(3);

  const log = await waitFor(async () => {
    const [first] = await ctx.client.sessions.logs({ name: 'cedar' });

    expect(first?.state).toBe('ended');

    return first;
  });

  expect(log).toMatchObject({ session: 'work', end: 9, exitCode: 3 });
  expect(requests).not.toContain('activity');
});

test('it leaves the terminal to its viewer and lets the imp sleep while a log is live', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'cedar' });

  const viewer = await ctx.imps.openExec('cedar', {
    argv: ['sh'],
    tty: true,
    session: 'work',
    log: true,
  });

  const events = viewer.events();

  ctx.writeOutput('shown');

  await events.next();

  await waitFor(async () => {
    const [first] = await ctx.client.sessions.logs({ name: 'cedar' });

    expect(first?.logEnd).toBe(5);
  });

  ctx.writeOutput('still shown');

  const event = await events.next();

  viewer.close();

  await waitFor(() => {
    expect(ctx.imps.tracker.count(imp.id, 'exec')).toBe(0);
  });

  ctx.advance(ctx.config.idleTimeoutS * 1000 + 1);

  await ctx.impd.idle.runCheck();

  const view = await ctx.client.imps.get({ name: 'cedar' });
  const logs = await ctx.client.sessions.logs({ name: 'cedar' });

  expect({ event, logs: logs.map((log) => log.state), imp: view.state }).toMatchObject({
    event: { value: { type: 'stdout', data: new TextEncoder().encode('still shown') } },
    logs: ['live'],
    imp: 'sleeping',
  });
});

test('it clears watchdog silence and saves newly seen sessions before idle sleep', async () => {
  const ctx = await setupTest({ customAgent: true, frozenClockMs: Date.UTC(2026, 1, 12) });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'reed' });
  const record = await readImpByName(ctx.db, imp.name);

  const watchdog = ctx.impd.watchdog;

  invariant(record && watchdog);

  watchdog.follow({ ...record, vmID: record.vmId }, { kind: 'silent' });
  ctx.advance(ctx.config.watchdogTimeoutS * 1000 + 1);
  ctx.fake.queue('agentReady', 'fail', 'fail');
  watchdog.follow({ ...record, vmID: record.vmId }, { kind: 'silent' });

  await watchdog.settle();

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const first = { available: true };

  const running = await ctx.impd.tableCore.readViewImps([imp.id]);

  const silenceAtSleep: ReturnType<typeof watchdog.impFields.read>[] = [];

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
          silenceAtSleep.push(watchdog.impFields.read(running));
        }

        socket.end();
      }
    },
    { stack: ctx.stack },
  );

  ctx.advance(ctx.config.idleTimeoutS * 1000 + 1);

  const reported = await watchdog.impFields.read(running);

  await ctx.impd.idle.runCheck();

  const meta = await readSleepMeta(ctx.db, paths.impId);
  const [atSleep, ...later] = await Promise.all(silenceAtSleep);

  invariant(atSleep);

  expect([...reported.values()]).toStrictEqual([{ agentSilentSince: expect.any(Date) }]);
  expect([...atSleep.values(), ...later]).toStrictEqual([{}]);

  expect(meta?.sessions?.map((session) => [session.name, session.attached])).toStrictEqual([
    ['job', false],
  ]);
});
