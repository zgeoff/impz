import { expect, onTestFinished, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { buildKeyedMutex } from '@impz/shared/limits/keyed-mutex';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import {
  createGenerationLog,
  readGenerationMeta,
} from '../../../drivers/session-logs/create-generation-log';
import { createSessionLogStore } from '../../../drivers/session-logs/create-session-log-store';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { buildMockAgentSession } from '../../../test-utils/imps/build-mock-agent-session';
import { buildMockSessionOutput } from '../../../test-utils/imps/build-mock-session-output';
import { buildStubTapStream } from '../../../test-utils/imps/build-stub-tap-stream';
import { buildStubTapOpener } from '../../../test-utils/network/build-stub-tap-opener';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { dialStubAgent } from '../../../test-utils/vm/dial-stub-agent';
import type { ExecStream } from '../../../vm/agent-client/exec-stream';
import { buildStubGenerationLogGate } from '../test-utils/build-stub-generation-log-gate';
import type { LogDeps } from '../types';
import { createSessionLogs } from './session-log-service';
import type { SessionLogImp } from './session-log-service';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const root = await mkdtemp(join(tmpdir(), 'imp-session-logs-'));

  stack.defer(() => rm(root, { recursive: true, force: true }));

  const taps = buildStubTapOpener();
  const looks = { done: 0 };
  const timers = createFakeClock();
  const logger = getImpdLogger('session');

  const parts: Omit<LogDeps, 'limits' | 'now' | 'openTap'> = {
    store: createSessionLogStore(root, () => {
      throw new Error('no imp has a folder of its own here');
    }),
    log: {
      info: (message, fields) => {
        logger.info(message, fields ?? {});
      },
      warn: (message, fields) => {
        logger.warning(message, fields ?? {});
      },
    },
    withRoom: (_bytes, write) => write(),
    inOrder: buildKeyedMutex().runExclusive,
    startTimer: timers.schedule,
  };

  return {
    parts,
    stack,
    root,
    sessionLogsDir: join(root, 'session-logs'),
    timers,
    calls: taps.calls,
    answers: taps.answers,
    looks,
    openTap: taps.openTap,
    onLookDone: () => {
      looks.done += 1;
    },
  };
}

test('it taps a logged session from the start of its ring', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
    buildMockAgentSession({
      name: 'other',
      executionGeneration: 'b'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  expect(ctx.calls).toStrictEqual([{ session: 'main', resumeFrom: undefined }]);
});

test('it ends the log with the final end and exit code when its session exits', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  tap.write('hello ');
  tap.write('world');
  tap.emitEvent({ type: 'exit', code: 3, signal: 0 });

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.state).toBe('ended');
  });

  expect(logs.listLogs(imp)).toStrictEqual([
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      state: 'ended',
      logStart: 0,
      logEnd: 11,
      bytes: 11,
      end: 11,
      exitCode: 3,
      complete: true,
      startedAt: new Date(10_000),
      endedAt: new Date(10_000),
    },
  ]);

  expect(tap.state.closed).toBe(true);
});

test('it reads the logged bytes from the offset asked for', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  tap.write('hello world');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(11);
  });

  const read = await logs.readLog(imp, {
    session: 'main',
    executionGeneration: 'a'.repeat(32),
    from: 6,
  });

  invariant(!isRefused(read));

  const text = await read.data.text();

  expect(read.offset).toBe(6);
  expect(read.gap).toBeUndefined();
  expect(text).toBe('world');
});

test('it rejects a read past the end of the log', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  tap.write('hello world');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(11);
  });

  const refused = await logs.readLog(imp, {
    session: 'main',
    executionGeneration: 'a'.repeat(32),
    from: 12,
  });

  expect(refused).toMatchObject({ code: 'INVALID_RESUME', data: { end: 11, bufferStart: 0 } });
});

test('it refuses a read of a generation it holds no log of', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const refused = await logs.readLog(imp, {
    session: 'main',
    executionGeneration: 'b'.repeat(32),
    from: 0,
  });

  expect(refused).toMatchObject({ code: 'NOT_FOUND' });
});

test('it taps a dropped tap again from the end of its log', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const first = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(first.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  first.write('abc');
  first.drop();

  await waitFor(() => {
    expect(first.state.finished).toBe(true);
  });

  const second = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 3,
      end: 3,
      offset: 3,
      resume: { kind: 'exact' },
    }),
  );

  ctx.answers.push(() => Promise.resolve(second.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  expect(ctx.calls[1]).toStrictEqual({
    session: 'main',
    resumeFrom: { executionGeneration: 'a'.repeat(32), offset: 3 },
  });
});

test('it leaves a hole for the bytes the ring lost before a tap again', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const first = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(first.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  first.write('abc');
  first.drop();

  await waitFor(() => {
    expect(first.state.finished).toBe(true);
  });

  const second = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 10,
      end: 10,
      offset: 10,
      resume: { kind: 'gap', from: 3, to: 10 },
    }),
  );

  ctx.answers.push(() => Promise.resolve(second.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  second.write('klm');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(13);
  });

  const hole = await logs.readLog(imp, {
    session: 'main',
    executionGeneration: 'a'.repeat(32),
    from: 3,
  });

  invariant(!isRefused(hole));

  const text = await hole.data.text();

  const [log] = logs.listLogs(imp);

  invariant(log);

  expect(hole.offset).toBe(10);
  expect(hole.gap).toStrictEqual({ from: 3, to: 10 });
  expect(text).toBe('klm');
  expect(log.bytes).toBe(6);
  expect(log.complete).toBe(false);
});

test('it ends the log without a final end when its session is no longer listed', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  tap.write('x');
  tap.drop();

  await waitFor(() => {
    expect(tap.state.finished).toBe(true);
  });

  logs.observe(imp, []);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  const [log] = logs.listLogs(imp);

  invariant(log);

  expect(log.state).toBe('ended');
  expect(log.end).toBeUndefined();
  expect(log.complete).toBe(false);
});

test('it ends the log with the final end the agent kept when the session is gone', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  tap.write('done');
  tap.drop();

  await waitFor(() => {
    expect(tap.state.finished).toBe(true);
  });

  ctx.answers.push(() =>
    Promise.resolve(
      buildRefused('NOT_FOUND', 'no session "main"', {
        bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        coldBoots: [],
        previous: { executionGeneration: 'a'.repeat(32), end: 4, exitCode: null },
      }),
    ),
  );

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  const [log] = logs.listLogs(imp);

  invariant(log);

  expect(log.state).toBe('ended');
  expect(log.end).toBe(4);
  expect(log.exitCode).toBeNull();
  expect(log.complete).toBe(true);
});

test('it ends the old log and logs the next generation from its first offset when the generation changed', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const first = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(first.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  first.write('old');
  first.drop();

  await waitFor(() => {
    expect(first.state.finished).toBe(true);
  });

  const second = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'b'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 5,
      end: 5,
      offset: 5,
      resume: { kind: 'generation_changed', executionGeneration: 'b'.repeat(32), firstOffset: 5 },
      previous: { executionGeneration: 'a'.repeat(32), end: 3, exitCode: 0 },
    }),
  );

  ctx.answers.push(() => Promise.resolve(second.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  second.write('new');

  await waitFor(() => {
    expect(
      logs.listLogs(imp).find((log) => log.executionGeneration === 'b'.repeat(32))?.logEnd,
    ).toBe(8);
  });

  const old = logs.listLogs(imp).find((log) => log.executionGeneration === 'a'.repeat(32));
  const next = logs.listLogs(imp).find((log) => log.executionGeneration === 'b'.repeat(32));

  invariant(old);
  invariant(next);

  expect(old.state).toBe('ended');
  expect(old.end).toBe(3);
  expect(old.exitCode).toBe(0);
  expect(next.state).toBe('live');
  expect(next.logStart).toBe(5);
  expect(next.logEnd).toBe(8);
});

test('it closes the tap and removes the log when a live log is deleted', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  tap.write('secret');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(6);
  });

  const count = logs.removeLogs(imp, { session: 'main' });

  expect(count).toBe(1);
  expect(tap.state.closed).toBe(true);
  expect(logs.listLogs(imp)).toStrictEqual([]);
});

test('it never taps a deleted live log again', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  logs.removeLogs(imp, { session: 'main' });

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  expect(ctx.calls).toHaveLength(1);
  expect(logs.listLogs(imp)).toStrictEqual([]);
});

test('it taps a deleted ended log no more while the agent still lists its session', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  const replay = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 7,
      offset: 0,
    }),
  );

  ctx.answers.push(
    () => Promise.resolve(tap.stream),
    () => Promise.resolve(replay.stream),
  );

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  tap.write('logged\n');
  tap.emitEvent({ type: 'exit', code: 0, signal: 0 });

  await waitFor(() => {
    expect(tap.state.closed).toBe(true);
  });

  logs.removeLogs(imp, { session: 'main' });

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  expect(ctx.calls).toHaveLength(1);
  expect(logs.listLogs(imp)).toStrictEqual([]);
});

test("it never deletes another session's log or another imp's logs", async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const neighbour: SessionLogImp = {
    id: 'imp-2',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock-2.sock'),
    sessionLogsDir: join(ctx.root, 'imp-2-session-logs'),
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const planted = await Promise.all(
    [
      {
        directory: join(imp.sessionLogsDir, 'a'.repeat(32)),
        session: 'main',
        generation: 'a'.repeat(32),
      },
      {
        directory: join(imp.sessionLogsDir, 'b'.repeat(32)),
        session: 'other',
        generation: 'b'.repeat(32),
      },
      {
        directory: join(neighbour.sessionLogsDir, 'c'.repeat(32)),
        session: 'main',
        generation: 'c'.repeat(32),
      },
    ].map((each) =>
      createGenerationLog(
        {
          directory: each.directory,
          segmentBytes: 512,
          maxBytes: 1024,
          withRoom: (_bytes, write) => write(),
          now: () => 9000,
          startTimer: ctx.timers.schedule,
        },
        {
          session: each.session,
          executionGeneration: each.generation,
          bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        },
      ),
    ),
  );

  ctx.stack.defer(() => {
    for (const log of planted) {
      log.abandon();
    }
  });

  await Promise.all(planted.map((log) => log.finish({ end: 0, exitCode: 0 })));

  const count = logs.removeLogs(imp, { session: 'main' });

  expect(count).toBe(1);
  expect(readdirSync(imp.sessionLogsDir).toSorted()).toStrictEqual(['.deleted', 'b'.repeat(32)]);
  expect(readdirSync(neighbour.sessionLogsDir)).toStrictEqual(['c'.repeat(32)]);
});

test('it leaves a log live when the imp starts during the close check', async () => {
  const ctx = await setupTest();

  const check = Promise.withResolvers<boolean>();
  const entered = Promise.withResolvers<void>();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'stopped',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
    checkEnd: () => {
      entered.resolve();

      return check.promise;
    },
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 100, impMaxBytes: 400, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    openTap: ctx.openTap,
    now: () => 1000,
  });

  const generation = 'a'.repeat(32);

  const log = await createGenerationLog(
    {
      directory: join(ctx.sessionLogsDir, generation),
      segmentBytes: 50,
      maxBytes: 100,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
      now: () => 1000,
    },
    {
      session: 'work',
      executionGeneration: generation,
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  log.abandon();

  const sweeping = logs.sweep([imp]);

  await entered.promise;

  check.resolve(false);

  await sweeping;

  expect(logs.listLogs(imp).map((entry) => entry.state)).toStrictEqual(['live']);
});

test.each([
  { failure: 'repairing segments', filename: 'meta.json.new' },
  { failure: 'reading metadata', filename: 'meta.json' },
])('it resumes a durable live log after startup fails while $failure', async (scenario) => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 100, impMaxBytes: 400, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 1000,
    openTap: ctx.openTap,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const generation = 'a'.repeat(32);
  const bootId = '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11';
  const directory = join(ctx.sessionLogsDir, generation);

  const log = await createGenerationLog(
    {
      directory,
      segmentBytes: 50,
      maxBytes: 100,
      withRoom: (_bytes, write) => write(),
      startTimer: () => () => {},
      now: () => 1000,
    },
    { session: 'work', executionGeneration: generation, bootId },
  );

  await log.append(new TextEncoder().encode('kept'));
  await log.commit();

  log.abandon();

  const blocker = join(directory, scenario.filename);
  const savedMeta = join(ctx.root, 'saved-meta.json');
  const hasMeta = existsSync(blocker);

  if (hasMeta) {
    renameSync(blocker, savedMeta);
  }

  mkdirSync(blocker);

  // The repair removes stray files before committing. A directory survives that file cleanup.
  writeFileSync(join(blocker, 'held'), '');

  await logs.sweep([imp], true);

  rmSync(blocker, { recursive: true });

  if (hasMeta) {
    renameSync(savedMeta, blocker);
  }

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: generation,
      bootID: bootId,
      bufferStart: 0,
      end: 4,
      offset: 4,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));
  logs.tapNow(imp, { name: 'work', executionGeneration: generation, bootId });
  tap.write('more');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(8);
  });
});

test('it ends the live logs of a stopped imp when it sweeps', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  await logs.sweep([{ ...imp, state: 'stopped' }]);

  const [log] = logs.listLogs(imp);

  invariant(log);

  expect(log.state).toBe('ended');
  expect(log.endedAt).toStrictEqual(new Date(10_000));
  expect(tap.state.closed).toBe(true);
});

test('it keeps an ended log until it is past its age when it sweeps', async () => {
  const ctx = await setupTest();

  const clock = { now: 10_000 };

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'stopped',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => clock.now,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const planted = await createGenerationLog(
    {
      directory: join(imp.sessionLogsDir, 'a'.repeat(32)),
      segmentBytes: 512,
      maxBytes: 1024,
      withRoom: (_bytes, write) => write(),
      now: () => 10_000,
      startTimer: ctx.timers.schedule,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    planted.abandon();
  });

  await planted.finish({ end: 0, exitCode: 0 });

  clock.now = 10_000 + 999;

  await logs.sweep([imp]);

  expect(readdirSync(imp.sessionLogsDir)).toStrictEqual(['a'.repeat(32)]);
});

test('it removes an ended log past its age when it sweeps', async () => {
  const ctx = await setupTest();

  const clock = { now: 10_000 };

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'stopped',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => clock.now,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const planted = await createGenerationLog(
    {
      directory: join(imp.sessionLogsDir, 'a'.repeat(32)),
      segmentBytes: 512,
      maxBytes: 1024,
      withRoom: (_bytes, write) => write(),
      now: () => 10_000,
      startTimer: ctx.timers.schedule,
    },
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    planted.abandon();
  });

  await planted.finish({ end: 0, exitCode: 0 });

  clock.now = 10_000 + 1001;

  await logs.sweep([imp]);

  expect(readdirSync(imp.sessionLogsDir)).toStrictEqual([]);
});

test('it never sweeps a live log, a young ended log, or the logs of an imp it was not given', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const neighbour: SessionLogImp = {
    id: 'imp-2',
    state: 'stopped',
    dial: dialStubAgent('/nonexistent/vsock-2.sock'),
    sessionLogsDir: join(ctx.root, 'imp-2-session-logs'),
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 100_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const planted = await Promise.all(
    [
      { directory: join(imp.sessionLogsDir, 'a'.repeat(32)), generation: 'a'.repeat(32), at: 1000 },
      {
        directory: join(imp.sessionLogsDir, 'b'.repeat(32)),
        generation: 'b'.repeat(32),
        at: 99_500,
      },
      { directory: join(imp.sessionLogsDir, 'c'.repeat(32)), generation: 'c'.repeat(32), at: 1000 },
      {
        directory: join(neighbour.sessionLogsDir, 'd'.repeat(32)),
        generation: 'd'.repeat(32),
        at: 1000,
      },
    ].map((each) =>
      createGenerationLog(
        {
          directory: each.directory,
          segmentBytes: 512,
          maxBytes: 1024,
          withRoom: (_bytes, write) => write(),
          now: () => each.at,
          startTimer: ctx.timers.schedule,
        },
        {
          session: 'main',
          executionGeneration: each.generation,
          bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        },
      ),
    ),
  );

  ctx.stack.defer(() => {
    for (const log of planted) {
      log.abandon();
    }
  });

  await Promise.all(planted.slice(1).map((log) => log.finish({ end: 0, exitCode: 0 })));
  await logs.sweep([imp]);

  expect(readdirSync(imp.sessionLogsDir).toSorted()).toStrictEqual([
    'a'.repeat(32),
    'b'.repeat(32),
  ]);

  expect(readdirSync(neighbour.sessionLogsDir)).toStrictEqual(['d'.repeat(32)]);
});

test.each([
  ['the later name', 'c'.repeat(32), 'a'.repeat(32)],
  ['the earlier name', 'a'.repeat(32), 'c'.repeat(32)],
])(
  'it removes the oldest ended log first once the imp passes its limit, when that log has %s',
  async (_label, olderGeneration, newerGeneration) => {
    const ctx = await setupTest();

    const imp: SessionLogImp = {
      id: 'imp-1',
      state: 'running',
      dial: dialStubAgent('/nonexistent/vsock.sock'),
      sessionLogsDir: ctx.sessionLogsDir,
    };

    const clock = { now: 10_000 };

    const logs = createSessionLogs({
      limits: { generationMaxBytes: 1024, impMaxBytes: 1000, impMaxLive: 8, maxAgeMs: 1e9 },
      ...ctx.parts,
      now: () => clock.now,
      openTap: ctx.openTap,
      onLookDone: ctx.onLookDone,
    });

    ctx.stack.defer(() => {
      logs.forgetImp(imp.id);
    });

    const older = buildStubTapStream(
      buildMockSessionOutput({
        executionGeneration: olderGeneration,
        bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        bufferStart: 0,
        end: 0,
        offset: 0,
      }),
    );

    ctx.answers.push(() => Promise.resolve(older.stream));

    logs.observe(imp, [
      buildMockAgentSession({
        name: 'main',
        executionGeneration: olderGeneration,
        bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        log: true,
      }),
    ]);

    await waitFor(() => {
      expect(ctx.looks.done).toBe(1);
    });

    older.write('o'.repeat(300));
    older.emitEvent({ type: 'exit', code: 0, signal: 0 });

    await waitFor(() => {
      expect(
        logs.listLogs(imp).find((log) => log.executionGeneration === olderGeneration)?.state,
      ).toBe('ended');
    });

    clock.now = 20_000;

    const newer = buildStubTapStream(
      buildMockSessionOutput({
        executionGeneration: newerGeneration,
        bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        bufferStart: 0,
        end: 0,
        offset: 0,
      }),
    );

    ctx.answers.push(() => Promise.resolve(newer.stream));

    logs.observe(imp, [
      buildMockAgentSession({
        name: 'main',
        executionGeneration: newerGeneration,
        bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        log: true,
      }),
    ]);

    await waitFor(() => {
      expect(ctx.looks.done).toBe(2);
    });

    newer.write('n'.repeat(300));
    newer.emitEvent({ type: 'exit', code: 0, signal: 0 });

    await waitFor(() => {
      expect(
        logs.listLogs(imp).find((log) => log.executionGeneration === newerGeneration)?.state,
      ).toBe('ended');
    });

    clock.now = 30_000;

    const second = buildStubTapStream(
      buildMockSessionOutput({
        executionGeneration: 'b'.repeat(32),
        bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        bufferStart: 0,
        end: 0,
        offset: 0,
      }),
    );

    ctx.answers.push(() => Promise.resolve(second.stream));

    logs.observe(imp, [
      buildMockAgentSession({
        name: 'main',
        executionGeneration: 'b'.repeat(32),
        bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        log: true,
      }),
    ]);

    await waitFor(() => {
      expect(ctx.looks.done).toBe(3);
    });

    second.write('b'.repeat(600));

    await waitFor(() => {
      expect(
        logs.listLogs(imp).find((log) => log.executionGeneration === 'b'.repeat(32))?.logEnd,
      ).toBe(600);
    });

    expect(logs.listLogs(imp).map((log) => log.executionGeneration)).toIncludeSameMembers([
      newerGeneration,
      'b'.repeat(32),
    ]);
  },
);

test.each([
  { cause: 'disk reserve', askRoom: () => Promise.resolve(buildRefused('DISK_FULL', 'full')) },
  {
    cause: 'segment ENOSPC',
    askRoom: () => Promise.reject(Object.assign(new Error('write'), { code: 'ENOSPC' })),
  },
  {
    cause: 'segment EDQUOT',
    askRoom: () => Promise.reject(Object.assign(new Error('write'), { code: 'EDQUOT' })),
  },
])('it stops the log for $cause and closes its tap', async (row) => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    withRoom: row.askRoom,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  const lines = captureImpdLogs();

  tap.write('x');

  await waitFor(() => {
    expect(tap.state.finished).toBe(true);
  });

  expect(logs.listLogs(imp)[0]?.stopped).toBe('disk_full');

  const generation = join(imp.sessionLogsDir, 'a'.repeat(32));

  expect(readGenerationMeta(generation)?.stopped).toBe('disk_full');
  expect(tap.state.closed).toBe(true);

  expect(lines).toStrictEqual([
    'INFO impd.session imp imp-1: stopped the log of session main: the disk reached its reserve',
  ]);
});

test.each(['ENOSPC', 'EDQUOT'])(
  'it stops the log once when opening a segment fails with %s',
  async (code) => {
    const ctx = await setupTest();

    const imp: SessionLogImp = {
      id: 'imp-1',
      state: 'running',
      dial: dialStubAgent('/nonexistent/vsock.sock'),
      sessionLogsDir: ctx.sessionLogsDir,
    };

    const createLog = ctx.parts.store.createLog;

    const logs = createSessionLogs({
      limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
      ...ctx.parts,
      store: {
        ...ctx.parts.store,
        createLog: async (options, identity) => {
          const log = await createLog(options, identity);

          const failure = Object.assign(new Error('open'), { code });

          return { ...log, prepareAppend: () => Promise.reject(failure) };
        },
      },
      now: () => 10_000,
      openTap: ctx.openTap,
      onLookDone: ctx.onLookDone,
    });

    ctx.stack.defer(() => {
      logs.forgetImp(imp.id);
    });

    const tap = buildStubTapStream(
      buildMockSessionOutput({
        executionGeneration: 'a'.repeat(32),
        bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        bufferStart: 0,
        end: 0,
        offset: 0,
      }),
    );

    ctx.answers.push(() => Promise.resolve(tap.stream));

    logs.observe(imp, [
      buildMockAgentSession({
        name: 'main',
        executionGeneration: 'a'.repeat(32),
        bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        log: true,
      }),
    ]);

    await waitFor(() => {
      expect(ctx.looks.done).toBe(1);
    });

    const lines = captureImpdLogs();

    tap.write('x');

    await waitFor(() => {
      expect(tap.state.finished).toBe(true);
    });

    const generation = join(imp.sessionLogsDir, 'a'.repeat(32));

    expect(readGenerationMeta(generation)?.stopped).toBe('disk_full');

    expect(lines).toStrictEqual([
      'INFO impd.session imp imp-1: stopped the log of session main: the disk reached its reserve',
    ]);
  },
);

test('it asks to stop a log on a full disk once, also when the stop can’t be saved', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const createLog = ctx.parts.store.createLog;
  const stops: string[] = [];

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    withRoom: () => Promise.resolve(buildRefused('DISK_FULL', 'full')),
    store: {
      ...ctx.parts.store,
      createLog: async (options, identity) => {
        const log = await createLog(options, identity);

        const failure = Object.assign(new Error('write'), { code: 'ENOSPC' });

        return {
          ...log,
          stop: (reason) => {
            stops.push(reason);

            return Promise.reject(failure);
          },
        };
      },
    },
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  tap.write('x');

  await waitFor(() => {
    expect(tap.state.closed).toBe(true);
  });

  expect(stops).toStrictEqual(['disk_full']);
});

test('it never taps a log that stopped for a full disk again', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    withRoom: () => Promise.resolve(buildRefused('DISK_FULL', 'full')),
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  tap.write('x');

  await waitFor(() => {
    expect(tap.state.finished).toBe(true);
  });

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  expect(ctx.calls).toHaveLength(1);
});

test('it taps a live log on from its end after impd restarts', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  tap.write('before');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(6);
  });

  fireNextTimer(ctx.timers);

  const logDir = join(imp.sessionLogsDir, 'a'.repeat(32));

  await waitFor(() => {
    expect(readGenerationMeta(logDir)?.segments).toStrictEqual([{ start: 0, length: 6 }]);
  });

  logs.forgetImp(imp.id);

  const restarted = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    restarted.forgetImp(imp.id);
  });

  const resumed = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 6,
      offset: 6,
      resume: { kind: 'exact' },
    }),
  );

  ctx.answers.push(() => Promise.resolve(resumed.stream));

  restarted.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  expect(ctx.calls[1]).toStrictEqual({
    session: 'main',
    resumeFrom: { executionGeneration: 'a'.repeat(32), offset: 6 },
  });
});

test('it keeps the bytes from before an impd restart in the log it goes on with', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  tap.write('before');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(6);
  });

  fireNextTimer(ctx.timers);

  const logDir = join(imp.sessionLogsDir, 'a'.repeat(32));

  await waitFor(() => {
    expect(readGenerationMeta(logDir)?.segments).toStrictEqual([{ start: 0, length: 6 }]);
  });

  logs.forgetImp(imp.id);

  const restarted = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    restarted.forgetImp(imp.id);
  });

  const resumed = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 6,
      offset: 6,
      resume: { kind: 'exact' },
    }),
  );

  ctx.answers.push(() => Promise.resolve(resumed.stream));

  restarted.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  resumed.write('+after');

  await waitFor(() => {
    expect(restarted.listLogs(imp)[0]?.logEnd).toBe(12);
  });

  const before = await restarted.readLog(imp, {
    session: 'main',
    executionGeneration: 'a'.repeat(32),
    from: 0,
  });

  const after = await restarted.readLog(imp, {
    session: 'main',
    executionGeneration: 'a'.repeat(32),
    from: 6,
  });

  invariant(!isRefused(before));
  invariant(!isRefused(after));

  const beforeText = await before.data.text();
  const afterText = await after.data.text();

  expect(beforeText).toBe('before');
  expect(afterText).toBe('+after');
});

test.each([
  ['a slash', '/'],
  ['a backslash', '\\'],
  ['a path with a slash', 'a/b'],
  ['a path with a backslash', String.raw`a\b`],
  ['the parent directory', '..'],
  ['the current directory', '.'],
  ['a relative escape', '../../../evil'],
  ['a relative escape with backslashes', String.raw`..\..\evil`],
  ['an absolute path', '/etc/passwd'],
  ['a drive path', String.raw`C:\evil`],
  ['a NUL', '\0'],
  ['a name holding a NUL', 'a\0b'],
  ['a 4096-character name', 'x'.repeat(4096)],
  ['an empty name', ''],
  ['31 hex digits and a slash', `${'a'.repeat(31)}/`],
  ['31 hex digits and a backslash', `${'a'.repeat(31)}\\`],
  ['hex digits that climb out and back', `${'a'.repeat(16)}/../${'a'.repeat(13)}`],
  ['31 hex digits after a slash', `/${'a'.repeat(31)}`],
  ['31 hex digits and a NUL', `${'a'.repeat(31)}\0`],
  ['31 hex digits', 'a'.repeat(31)],
  ['33 hex digits', 'a'.repeat(33)],
  ['32 uppercase hex digits', 'A'.repeat(32)],
  ['32 letters past f', 'g'.repeat(32)],
  ['a boot id', '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
])('it refuses a read of %s as a generation it holds no log of', async (_label, generation) => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const refused = await logs.readLog(imp, {
    session: 'main',
    executionGeneration: generation,
    from: 0,
  });

  expect(refused).toMatchObject({ code: 'NOT_FOUND' });
});

test('it touches neither the disk nor the agent for a session with a hostile generation', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const generations = [
    '/',
    '\\',
    'a/b',
    String.raw`a\b`,
    '..',
    '.',
    '../../../evil',
    String.raw`..\..\evil`,
    '/etc/passwd',
    String.raw`C:\evil`,
    '\0',
    'a\0b',
    'x'.repeat(4096),
    '',
    `${'a'.repeat(31)}/`,
    `${'a'.repeat(31)}\\`,
    `${'a'.repeat(16)}/../${'a'.repeat(13)}`,
    `/${'a'.repeat(31)}`,
    `${'a'.repeat(31)}\0`,
    'a'.repeat(31),
    'a'.repeat(33),
    'A'.repeat(32),
    'g'.repeat(32),
    '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  ];

  const targets = generations.flatMap((value) =>
    value.includes('\0')
      ? []
      : [
          resolvePath(ctx.sessionLogsDir, value),
          resolvePath(ctx.sessionLogsDir, value, 'meta.json'),
          resolvePath(ctx.sessionLogsDir, '.deleted', value),
        ],
  );

  const before = targets.filter((path) => existsSync(path));

  const sessions = generations.map((generation) =>
    buildMockAgentSession({
      name: 'main',
      executionGeneration: generation,
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  );

  logs.observe(imp, sessions);

  for (const session of sessions) {
    logs.tapNow(imp, session);
  }

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1 + sessions.length);
  });

  expect(ctx.calls).toStrictEqual([]);
  expect(readdirSync(ctx.root)).toStrictEqual([]);
  expect(targets.filter((path) => existsSync(path))).toStrictEqual(before);
});

test('it touches neither the disk nor the agent for a session with a hostile boot id', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const bootIds = [
    '/',
    '\\',
    'a/b',
    String.raw`a\b`,
    '..',
    '.',
    '../../../evil',
    String.raw`..\..\evil`,
    '/etc/passwd',
    String.raw`C:\evil`,
    '\0',
    'a\0b',
    'x'.repeat(4096),
    '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d1/',
    '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d1\\',
    '../c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11\0',
    'f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d110',
    '4F3C0F86-8F8B-4C45-A3B4-8E1C1E9B0D11',
    '4g3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    '4f3c0f868f8b4c45a3b48e1c1e9b0d11',
  ];

  const targets = bootIds.flatMap((value) =>
    value.includes('\0')
      ? []
      : [
          resolvePath(ctx.sessionLogsDir, value),
          resolvePath(ctx.sessionLogsDir, value, 'meta.json'),
          resolvePath(ctx.sessionLogsDir, '.deleted', value),
        ],
  );

  const before = targets.filter((path) => existsSync(path));

  const sessions = bootIds.map((bootId) =>
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId,
      log: true,
    }),
  );

  logs.observe(imp, sessions);

  for (const session of sessions) {
    logs.tapNow(imp, session);
  }

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1 + sessions.length);
  });

  expect(ctx.calls).toStrictEqual([]);
  expect(readdirSync(ctx.root)).toStrictEqual([]);
  expect(targets.filter((path) => existsSync(path))).toStrictEqual(before);
});

test('it touches neither the disk nor the agent for a session with a hostile name', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const names = [
    '/',
    '\\',
    'a/b',
    String.raw`a\b`,
    '..',
    '.',
    '../../../evil',
    String.raw`..\..\evil`,
    '/etc/passwd',
    String.raw`C:\evil`,
    '\0',
    'a\0b',
    'x'.repeat(4096),
    '',
    'main/..',
    String.raw`main\x`,
    'main\0',
    'a'.repeat(33),
    'Main',
    '-main',
    'main.log',
  ];

  const targets = names.flatMap((value) =>
    value.includes('\0')
      ? []
      : [
          resolvePath(ctx.sessionLogsDir, value),
          resolvePath(ctx.sessionLogsDir, value, 'meta.json'),
          resolvePath(ctx.sessionLogsDir, '.deleted', value),
        ],
  );

  const before = targets.filter((path) => existsSync(path));

  const sessions = names.map((name) =>
    buildMockAgentSession({
      name,
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  );

  logs.observe(imp, sessions);

  for (const session of sessions) {
    logs.tapNow(imp, session);
  }

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1 + sessions.length);
  });

  expect(ctx.calls).toStrictEqual([]);
  expect(readdirSync(ctx.root)).toStrictEqual([]);
  expect(targets.filter((path) => existsSync(path))).toStrictEqual(before);
});

test.each([
  ['a slash as its generation', '/', '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  ['a backslash as its generation', '\\', '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  ['a path with a slash as its generation', 'a/b', '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  [
    'a path with a backslash as its generation',
    String.raw`a\b`,
    '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  ],
  ['the parent directory as its generation', '..', '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  ['the current directory as its generation', '.', '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  ['a relative escape as its generation', '../../../evil', '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  [
    'a relative escape with backslashes as its generation',
    String.raw`..\..\evil`,
    '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  ],
  ['an absolute path as its generation', '/etc/hostname', '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  ['a drive path as its generation', String.raw`C:\evil`, '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  ['a NUL as its generation', '\0', '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  ['a name holding a NUL as its generation', 'a\0b', '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  [
    'a 4096-character name as its generation',
    'x'.repeat(4096),
    '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  ],
  ['an empty name as its generation', '', '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  [
    '31 hex digits and a slash as its generation',
    `${'a'.repeat(31)}/`,
    '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  ],
  [
    '31 hex digits and a backslash as its generation',
    `${'a'.repeat(31)}\\`,
    '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  ],
  [
    'hex digits that climb out and back as its generation',
    `${'a'.repeat(16)}/../${'a'.repeat(13)}`,
    '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  ],
  [
    '31 hex digits after a slash as its generation',
    `/${'a'.repeat(31)}`,
    '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  ],
  [
    '31 hex digits and a NUL as its generation',
    `${'a'.repeat(31)}\0`,
    '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  ],
  ['31 hex digits as its generation', 'a'.repeat(31), '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  ['33 hex digits as its generation', 'a'.repeat(33), '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  [
    '32 uppercase hex digits as its generation',
    'A'.repeat(32),
    '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  ],
  ['32 letters past f as its generation', 'g'.repeat(32), '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  [
    'a boot id as its generation',
    '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  ],
  ['a slash as its boot id', 'b'.repeat(32), '/'],
  ['a backslash as its boot id', 'b'.repeat(32), '\\'],
  ['a path with a slash as its boot id', 'b'.repeat(32), 'a/b'],
  ['a path with a backslash as its boot id', 'b'.repeat(32), String.raw`a\b`],
  ['the parent directory as its boot id', 'b'.repeat(32), '..'],
  ['the current directory as its boot id', 'b'.repeat(32), '.'],
  ['a relative escape as its boot id', 'b'.repeat(32), '../../../evil'],
  ['a relative escape with backslashes as its boot id', 'b'.repeat(32), String.raw`..\..\evil`],
  ['an absolute path as its boot id', 'b'.repeat(32), '/etc/passwd'],
  ['a drive path as its boot id', 'b'.repeat(32), String.raw`C:\evil`],
  ['a NUL as its boot id', 'b'.repeat(32), '\0'],
  ['a name holding a NUL as its boot id', 'b'.repeat(32), 'a\0b'],
  ['a 4096-character name as its boot id', 'b'.repeat(32), 'x'.repeat(4096)],
  ['a boot id ending in a slash', 'b'.repeat(32), '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d1/'],
  ['a boot id ending in a backslash', 'b'.repeat(32), '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d1\\'],
  ['a boot id that climbs out', 'b'.repeat(32), '../c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  ['a boot id and a NUL', 'b'.repeat(32), '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11\0'],
  ['a boot id one character short', 'b'.repeat(32), 'f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  ['a boot id one character long', 'b'.repeat(32), '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d110'],
  ['an uppercase boot id', 'b'.repeat(32), '4F3C0F86-8F8B-4C45-A3B4-8E1C1E9B0D11'],
  ['a boot id with a letter past f', 'b'.repeat(32), '4g3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11'],
  ['a boot id without its dashes', 'b'.repeat(32), '4f3c0f868f8b4c45a3b48e1c1e9b0d11'],
])(
  'it closes a changed-generation tap that names %s and makes nothing',
  async (_label, generation, bootId) => {
    const ctx = await setupTest();

    const imp: SessionLogImp = {
      id: 'imp-1',
      state: 'running',
      dial: dialStubAgent('/nonexistent/vsock.sock'),
      sessionLogsDir: ctx.sessionLogsDir,
    };

    const logs = createSessionLogs({
      limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
      ...ctx.parts,
      now: () => 10_000,
      openTap: ctx.openTap,
      onLookDone: ctx.onLookDone,
    });

    ctx.stack.defer(() => {
      logs.forgetImp(imp.id);
    });

    const first = buildStubTapStream(
      buildMockSessionOutput({
        executionGeneration: 'a'.repeat(32),
        bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        bufferStart: 0,
        end: 0,
        offset: 0,
      }),
    );

    ctx.answers.push(() => Promise.resolve(first.stream));

    logs.observe(imp, [
      buildMockAgentSession({
        name: 'main',
        executionGeneration: 'a'.repeat(32),
        bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        log: true,
      }),
    ]);

    await waitFor(() => {
      expect(ctx.looks.done).toBe(1);
    });

    first.write('old');
    first.drop();

    await waitFor(() => {
      expect(first.state.finished).toBe(true);
    });

    const targets = [
      resolvePath(ctx.sessionLogsDir, generation),
      resolvePath(ctx.sessionLogsDir, generation, 'meta.json'),
      resolvePath(ctx.sessionLogsDir, '.deleted', generation),
      resolvePath(ctx.sessionLogsDir, bootId),
      resolvePath(ctx.sessionLogsDir, bootId, 'meta.json'),
      resolvePath(ctx.sessionLogsDir, '.deleted', bootId),
    ];

    const before = targets.filter((path) => existsSync(path));

    const forged = buildStubTapStream(
      buildMockSessionOutput({
        executionGeneration: generation,
        bootID: bootId,
        bufferStart: 5,
        end: 5,
        offset: 5,
        resume: { kind: 'generation_changed', executionGeneration: generation, firstOffset: 5 },
        previous: { executionGeneration: 'a'.repeat(32), end: 3, exitCode: 0 },
      }),
    );

    ctx.answers.push(() => Promise.resolve(forged.stream));

    logs.observe(imp, [
      buildMockAgentSession({
        name: 'main',
        executionGeneration: 'a'.repeat(32),
        bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        log: true,
      }),
    ]);

    await waitFor(() => {
      expect(ctx.looks.done).toBe(2);
    });

    expect(forged.state.closed).toBe(true);
    expect(readdirSync(ctx.sessionLogsDir)).toStrictEqual(['a'.repeat(32)]);
    expect(logs.listLogs(imp)[0]?.state).toBe('live');
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(3);
    expect(targets.filter((path) => existsSync(path))).toStrictEqual(before);
  },
);

test('it lists no log for a meta on disk that names another generation', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  mkdirSync(join(imp.sessionLogsDir, 'a'.repeat(32)), { recursive: true });

  writeFileSync(
    join(imp.sessionLogsDir, 'a'.repeat(32), 'meta.json'),
    JSON.stringify({
      version: 1,
      session: 'main',
      executionGeneration: '../../evil',
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      startedAt: 1,
      origin: 0,
      segments: [],
      state: 'live',
    }),
  );

  expect(logs.listLogs(imp)).toStrictEqual([]);
});

test('it leaves a directory alone whose meta names another generation', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  mkdirSync(join(imp.sessionLogsDir, 'a'.repeat(32)), { recursive: true });

  writeFileSync(
    join(imp.sessionLogsDir, 'a'.repeat(32), 'meta.json'),
    JSON.stringify({
      version: 1,
      session: 'main',
      executionGeneration: '../../evil',
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      startedAt: 1,
      origin: 0,
      segments: [],
      state: 'live',
    }),
  );

  logs.observe(imp, []);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  const logDir = join(imp.sessionLogsDir, 'a'.repeat(32));

  expect(readdirSync(logDir)).toStrictEqual(['meta.json']);
  expect(readdirSync(imp.sessionLogsDir)).toStrictEqual(['a'.repeat(32)]);
});

test('it logs at most its cap of generations for a forged agent that lists many', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const generations = Array.from({ length: 30 }, (_, index) =>
    index.toString(16).padStart(32, '0'),
  );

  ctx.answers.push(
    ...generations.map((generation) => {
      const tap = buildStubTapStream(
        buildMockSessionOutput({
          executionGeneration: generation,
          bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
          bufferStart: 0,
          end: 0,
          offset: 0,
        }),
      );

      return () => Promise.resolve(tap.stream);
    }),
  );

  logs.observe(
    imp,
    generations.map((generation) =>
      buildMockAgentSession({
        name: 'main',
        executionGeneration: generation,
        bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        log: true,
      }),
    ),
  );

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  expect(logs.listLogs(imp)).toHaveLength(8);
  expect(ctx.calls).toHaveLength(8);
});

test('it says at most once a minute that an imp has its cap of live logs', async () => {
  const ctx = await setupTest();

  const lines = captureImpdLogs();
  const clock = createFakeClock({ startMs: 100_000 });

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 1, maxAgeMs: 1000 },
    ...ctx.parts,
    now: clock.now,
    startTimer: clock.schedule,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: '0d6f3a2b9c8e4f1a7b5c3d2e1f0a9b8c',
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  const sessions = [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: '0d6f3a2b9c8e4f1a7b5c3d2e1f0a9b8c',
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
    buildMockAgentSession({
      name: 'side',
      executionGeneration: '7e2a9c4b1d8f3e6a5b0c9d2e4f1a8b3c',
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ];

  logs.observe(imp, sessions);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  clock.advance(59_999);
  logs.observe(imp, sessions);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  expect(lines).toStrictEqual([
    'INFO impd.session imp imp-1: logs no more sessions: it has 1 live logs',
  ]);
});

test('it says again that an imp has its cap of live logs once a minute has passed', async () => {
  const ctx = await setupTest();

  const lines = captureImpdLogs();
  const clock = createFakeClock({ startMs: 100_000 });

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 1, maxAgeMs: 1000 },
    ...ctx.parts,
    now: clock.now,
    startTimer: clock.schedule,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: '0d6f3a2b9c8e4f1a7b5c3d2e1f0a9b8c',
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  const sessions = [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: '0d6f3a2b9c8e4f1a7b5c3d2e1f0a9b8c',
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
    buildMockAgentSession({
      name: 'side',
      executionGeneration: '7e2a9c4b1d8f3e6a5b0c9d2e4f1a8b3c',
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ];

  logs.observe(imp, sessions);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  clock.advance(60_000);
  logs.observe(imp, sessions);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  expect(lines).toStrictEqual([
    'INFO impd.session imp imp-1: logs no more sessions: it has 1 live logs',
    'INFO impd.session imp imp-1: logs no more sessions: it has 1 live logs',
  ]);
});

test('it keeps the imp under its limit while its logs roll past their first segment', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const generations = Array.from({ length: 8 }, (_, index) => index.toString(16).padStart(32, '0'));

  const feeds = generations.map((generation) =>
    buildStubTapStream(
      buildMockSessionOutput({
        executionGeneration: generation,
        bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        bufferStart: 0,
        end: 0,
        offset: 0,
      }),
    ),
  );

  ctx.answers.push(...feeds.map((feed) => () => Promise.resolve(feed.stream)));

  logs.observe(
    imp,
    generations.map((generation) =>
      buildMockAgentSession({
        name: 'main',
        executionGeneration: generation,
        bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        log: true,
      }),
    ),
  );

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  for (let round = 1; round <= 6; round += 1) {
    for (const feed of feeds) {
      feed.write('x'.repeat(512));
    }
  }

  for (const feed of feeds) {
    feed.drop();
  }

  await waitFor(() => {
    expect(feeds.map((feed) => feed.state.finished)).toSatisfyAll(
      (isFinished: boolean) => isFinished,
    );
  });

  const kept = readdirSync(imp.sessionLogsDir, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.seg'))
    .reduce((sum, path) => sum + Bun.file(join(imp.sessionLogsDir, path)).size, 0);

  expect(kept).toBeLessThanOrEqual(4096);
});

test('it keeps the imp under its limit while a log grows within one segment', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 2048, impMaxBytes: 1000, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const ended = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(ended.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  ended.write('e'.repeat(900));
  ended.emitEvent({ type: 'exit', code: 0, signal: 0 });

  await waitFor(() => {
    expect(ended.state.finished).toBe(true);
  });

  const growing = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'b'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(growing.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'b'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  growing.write('g');

  for (let piece = 0; piece < 10; piece += 1) {
    growing.write('g'.repeat(30));
  }

  growing.emitEvent({ type: 'exit', code: 0, signal: 0 });

  await waitFor(() => {
    expect(growing.state.finished).toBe(true);
  });

  await logs.sweep([imp]);

  const kept = readdirSync(imp.sessionLogsDir, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.seg'))
    .reduce((sum, path) => sum + Bun.file(join(imp.sessionLogsDir, path)).size, 0);

  expect(kept).toBeLessThanOrEqual(1000);
  expect(logs.listLogs(imp).map((log) => log.executionGeneration)).toStrictEqual(['b'.repeat(32)]);
});

test('it stops the growing log at the imp limit while a newer log is idle', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 400, impMaxBytes: 150, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const first = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  const second = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'b'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(first.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  first.write('a'.repeat(100));

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(100);
  });

  ctx.answers.push(() => Promise.resolve(second.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
    buildMockAgentSession({
      name: 'other',
      executionGeneration: 'b'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  const lines = captureImpdLogs();

  second.write('b'.repeat(25));

  await waitFor(() => {
    const other = logs.listLogs(imp).find((log) => log.executionGeneration === 'b'.repeat(32));

    expect(other?.bytes).toBe(25);
  });

  first.write('a'.repeat(100));

  await waitFor(() => {
    expect(first.state.finished).toBe(true);
  });

  const older = logs.listLogs(imp).find((log) => log.executionGeneration === 'a'.repeat(32));
  const newer = logs.listLogs(imp).find((log) => log.executionGeneration === 'b'.repeat(32));

  invariant(older);
  invariant(newer);

  expect(older.stopped).toBe('imp_limit');
  expect(first.state.closed).toBe(true);
  expect(newer.stopped).toBeUndefined();
  expect(older.bytes + newer.bytes).toBe(150);

  expect(lines).toStrictEqual([
    'INFO impd.session imp imp-1: stopped the log of session main: its logs reached IMP_SESSION_LOG_IMP_MAX_MIB',
  ]);
});

test('it rotates the writing log before evicting an ended log for space', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const bootId = '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11';

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 16, impMaxBytes: 64, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  for (const name of ['a', 'b', 'c']) {
    const executionGeneration = name.repeat(32);

    const ended = await createGenerationLog(
      {
        directory: join(imp.sessionLogsDir, executionGeneration),
        segmentBytes: 8,
        maxBytes: 16,
        withRoom: (_bytes, write) => write(),
        now: () => 9500,
        startTimer: ctx.timers.schedule,
      },
      { session: name, executionGeneration, bootId },
    );

    ctx.stack.defer(ended.abandon);

    await ended.append(new TextEncoder().encode(name.repeat(16)));
    await ended.finish({ end: 16, exitCode: 0 });
  }

  const executionGeneration = 'd'.repeat(32);

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration,
      bootID: bootId,
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));
  logs.tapNow(imp, { name: 'writer', executionGeneration, bootId });
  tap.write('0123456789abcdef');

  await waitFor(() => {
    expect(logs.listLogs(imp, 'writer')[0]?.logEnd).toBe(16);
  });

  tap.write('g');

  await waitFor(() => {
    expect(logs.listLogs(imp, 'writer')[0]?.logEnd).toBe(17);
  });

  expect(logs.listLogs(imp).map((log) => [log.session, log.bytes])).toIncludeSameMembers([
    ['a', 16],
    ['b', 16],
    ['c', 16],
    ['writer', 9],
  ]);
});

test.each([
  {
    failure: 'unreadable',
    breakMeta: (path: string) => {
      mkdirSync(path);
    },
  },
  {
    failure: 'malformed',
    breakMeta: (path: string) => {
      writeFileSync(path, '{');
    },
  },
])(
  'it copies with measurable headroom and retries from the cap when metadata is $failure',
  async (row) => {
    const ctx = await setupTest();

    const imp: SessionLogImp = {
      id: 'imp-1',
      state: 'running',
      dial: dialStubAgent('/nonexistent/vsock.sock'),
      sessionLogsDir: ctx.sessionLogsDir,
    };

    const logs = createSessionLogs({
      limits: { generationMaxBytes: 100, impMaxBytes: 10, impMaxLive: 8, maxAgeMs: 1000 },
      ...ctx.parts,
      now: () => 10_000,
      openTap: ctx.openTap,
    });

    ctx.stack.defer(() => {
      logs.forgetImp(imp.id);
    });

    const executionGeneration = 'a'.repeat(32);
    const bootId = '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11';
    const session = { name: 'writer', executionGeneration, bootId };
    const output = { executionGeneration, bootId, bufferStart: 0 };
    const first = buildStubTapStream(buildMockSessionOutput({ ...output, end: 0, offset: 0 }));
    const resumed = buildStubTapStream(buildMockSessionOutput({ ...output, end: 6, offset: 6 }));

    ctx.answers.push(
      () => Promise.resolve(first.stream),
      () => Promise.resolve(resumed.stream),
    );

    logs.tapNow(imp, session);
    first.write('1234');

    await waitFor(() => {
      expect(logs.listLogs(imp, session.name)[0]?.logEnd).toBe(4);
    });

    const endedGeneration = 'b'.repeat(32);
    const directory = join(ctx.sessionLogsDir, endedGeneration);

    const ended = await createGenerationLog(
      {
        directory,
        segmentBytes: 50,
        maxBytes: 100,
        withRoom: (_bytes, write) => write(),
        now: () => 9000,
        startTimer: ctx.timers.schedule,
      },
      { session: 'idle', executionGeneration: endedGeneration, bootId },
    );

    ctx.stack.defer(ended.abandon);

    await ended.append(new TextEncoder().encode('idle'));
    await ended.finish({ end: 4, exitCode: 0 });

    const meta = join(directory, 'meta.json');
    const savedMeta = join(ctx.root, 'saved-meta.json');

    renameSync(meta, savedMeta);

    row.breakMeta(meta);
    first.write('56');

    await waitFor(() => {
      expect(logs.listLogs(imp, session.name)[0]?.logEnd).toBe(6);
    });

    first.write('7890');

    await waitFor(() => {
      expect(first.state.closed).toBe(true);
    });

    rmSync(meta, { recursive: true });
    renameSync(savedMeta, meta);

    expect(logs.listLogs(imp, session.name)[0]).toMatchObject({ state: 'live', bytes: 6 });
    expect(logs.listLogs(imp).reduce((total, log) => total + log.bytes, 0)).toBe(10);

    logs.tapNow(imp, session);
    resumed.write('7890');

    await waitFor(() => {
      expect(logs.listLogs(imp, session.name)[0]?.logEnd).toBe(10);
    });

    expect(ctx.calls.at(-1)?.resumeFrom).toMatchObject({ executionGeneration, offset: 6 });

    expect(logs.listLogs(imp).map((log) => log.executionGeneration)).toStrictEqual([
      executionGeneration,
    ]);
  },
);

test('it never taps a log that stopped at the imp limit again', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 200, impMaxBytes: 150, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const first = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  const second = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'b'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(
    () => Promise.resolve(first.stream),
    () => Promise.resolve(second.stream),
  );

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  first.write('a'.repeat(100));

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(100);
  });

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
    buildMockAgentSession({
      name: 'other',
      executionGeneration: 'b'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  second.write('b'.repeat(100));

  await waitFor(() => {
    expect(second.state.finished).toBe(true);
  });

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
    buildMockAgentSession({
      name: 'other',
      executionGeneration: 'b'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(3);
  });

  expect(ctx.calls).toHaveLength(2);
});

test('it leaves no directory behind for a log being made when the imp is destroyed', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.tapNow(imp, {
    name: 'main',
    executionGeneration: 'a'.repeat(32),
    bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  });

  logs.forgetImp(imp.id);

  rmSync(imp.sessionLogsDir, { recursive: true, force: true });

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  expect(existsSync(imp.sessionLogsDir)).toBe(false);
  expect(ctx.calls).toStrictEqual([]);
});

test('it writes nothing for work from before a destroy once the imp is moved home', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.tapNow(imp, {
    name: 'main',
    executionGeneration: 'a'.repeat(32),
    bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  });

  logs.forgetImp(imp.id);

  rmSync(imp.sessionLogsDir, { recursive: true, force: true });

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'b'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  logs.admitImp(imp.id);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  expect(ctx.calls).toStrictEqual([]);
  expect(existsSync(imp.sessionLogsDir)).toBe(false);
});

test('it logs again for an imp moved home under its id after a destroy', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  logs.tapNow(imp, {
    name: 'main',
    executionGeneration: 'a'.repeat(32),
    bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  });

  logs.forgetImp(imp.id);

  rmSync(imp.sessionLogsDir, { recursive: true, force: true });

  logs.admitImp(imp.id);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'b'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.tapNow(imp, {
    name: 'main',
    executionGeneration: 'b'.repeat(32),
    bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
  });

  tap.write('home');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(4);
  });

  expect(logs.listLogs(imp).map((log) => log.executionGeneration)).toStrictEqual(['b'.repeat(32)]);
});

test.each([
  ['the same generation', 'a'.repeat(32), undefined, undefined],
  [
    'a changed generation',
    'b'.repeat(32),
    { kind: 'generation_changed', executionGeneration: 'b'.repeat(32), firstOffset: 0 } as const,
    { executionGeneration: 'a'.repeat(32), end: 3, exitCode: 0 },
  ],
])(
  'it writes nothing from a tap of %s from before a destroy that opens once the imp is back',
  async (_label, generation, resume, previous) => {
    const ctx = await setupTest();

    const imp: SessionLogImp = {
      id: 'imp-1',
      state: 'running',
      dial: dialStubAgent('/nonexistent/vsock.sock'),
      sessionLogsDir: ctx.sessionLogsDir,
    };

    const logs = createSessionLogs({
      limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
      ...ctx.parts,
      now: () => 10_000,
      openTap: ctx.openTap,
      onLookDone: ctx.onLookDone,
    });

    ctx.stack.defer(() => {
      logs.forgetImp(imp.id);
    });

    const opened = Promise.withResolvers<ExecStream | Refused>();

    ctx.answers.push(() => opened.promise);

    logs.observe(imp, [
      buildMockAgentSession({
        name: 'main',
        executionGeneration: 'a'.repeat(32),
        bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        log: true,
      }),
    ]);

    await waitFor(() => {
      expect(ctx.calls).toHaveLength(1);
    });

    logs.forgetImp(imp.id);

    rmSync(imp.sessionLogsDir, { recursive: true, force: true });

    logs.admitImp(imp.id);

    const current = buildStubTapStream(
      buildMockSessionOutput({
        executionGeneration: 'a'.repeat(32),
        bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        bufferStart: 0,
        end: 0,
        offset: 0,
      }),
    );

    ctx.answers.push(() => Promise.resolve(current.stream));

    logs.observe(imp, [
      buildMockAgentSession({
        name: 'main',
        executionGeneration: 'a'.repeat(32),
        bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        log: true,
      }),
    ]);

    current.write('new');

    await waitFor(() => {
      expect(logs.listLogs(imp)[0]?.logEnd).toBe(3);
    });

    const old = buildStubTapStream(
      buildMockSessionOutput({
        executionGeneration: generation,
        bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
        bufferStart: 0,
        end: 0,
        offset: 0,
        ...(resume !== undefined && { resume }),
        ...(previous !== undefined && { previous }),
      }),
    );

    old.write('old');
    opened.resolve(old.stream);

    await waitFor(() => {
      expect(ctx.looks.done).toBe(2);
    });

    current.write('+more');

    await waitFor(() => {
      expect(logs.listLogs(imp)[0]?.logEnd).toBe(8);
    });

    const read = await logs.readLog(imp, {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      from: 0,
    });

    invariant(!isRefused(read));

    const text = await read.data.text();

    expect(old.state.closed).toBe(true);
    expect(text).toBe('new+more');
    expect(logs.listLogs(imp)[0]?.state).toBe('live');
    expect(readdirSync(imp.sessionLogsDir)).toStrictEqual(['a'.repeat(32)]);
  },
);

test('it opens no second tap when a tap from before a destroy fails once the imp is back', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const opened = Promise.withResolvers<ExecStream | Refused>();

  ctx.answers.push(() => opened.promise);

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.calls).toHaveLength(1);
  });

  logs.forgetImp(imp.id);

  rmSync(imp.sessionLogsDir, { recursive: true, force: true });

  logs.admitImp(imp.id);

  const current = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(current.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  opened.resolve(
    buildRefused('NOT_FOUND', 'no session "main"', {
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      coldBoots: [],
      previous: { executionGeneration: 'a'.repeat(32), end: 0, exitCode: 0 },
    }),
  );

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(3);
  });

  current.write('new');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(3);
  });

  expect(ctx.calls).toHaveLength(2);
  expect(current.state.closed).toBe(false);
  expect(logs.listLogs(imp)[0]?.state).toBe('live');
});

test("it still ends the new life's log once its session is gone after a tap from before a destroy failed", async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const opened = Promise.withResolvers<ExecStream | Refused>();

  ctx.answers.push(() => opened.promise);

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.calls).toHaveLength(1);
  });

  logs.forgetImp(imp.id);

  rmSync(imp.sessionLogsDir, { recursive: true, force: true });

  logs.admitImp(imp.id);

  const current = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(current.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  opened.resolve(
    buildRefused('NOT_FOUND', 'no session "main"', {
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      coldBoots: [],
      previous: { executionGeneration: 'a'.repeat(32), end: 0, exitCode: 0 },
    }),
  );

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  current.drop();

  await waitFor(() => {
    expect(current.state.finished).toBe(true);
  });

  logs.observe(imp, []);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(3);
  });

  expect(logs.listLogs(imp)[0]?.state).toBe('ended');
});

test("it frees no slot of the imp's next life for a log made across a destroy and a move home", async () => {
  const ctx = await setupTest();

  const gate = buildStubGenerationLogGate({ operation: 'create', call: 1 });

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
    store: { ...ctx.parts.store, createLog: gate.createLog },
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await gate.reached;

  logs.forgetImp(imp.id);

  rmSync(imp.sessionLogsDir, { recursive: true, force: true });

  logs.admitImp(imp.id);

  const current = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(current.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  current.write('new');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(3);
  });

  gate.release();

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  current.write('+more');

  await waitFor(() => {
    expect(ctx.looks.done).toBe(3);
  });

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(8);
  });

  const [log] = logs.listLogs(imp);

  invariant(log);

  const closedBeforeDestroy = current.state.closed;

  logs.forgetImp(imp.id);

  expect(ctx.calls).toHaveLength(1);
  expect(closedBeforeDestroy).toBe(false);
  expect(log.state).toBe('live');
  expect(log.stopped).toBeUndefined();
  expect(current.state.closed).toBe(true);
});

test("it stops no log of the imp's next life for a limit check held across a destroy and a move home", async () => {
  const ctx = await setupTest();

  const gate = buildStubGenerationLogGate({ operation: 'removeOldestSegment', call: 1 });

  ctx.stack.defer(gate.release);

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 200, impMaxBytes: 175, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
    store: { ...ctx.parts.store, createLog: gate.createLog },
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const first = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(first.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  first.write('x'.repeat(200));

  await gate.reached;

  logs.forgetImp(imp.id);

  rmSync(imp.sessionLogsDir, { recursive: true, force: true });

  logs.admitImp(imp.id);

  const returned: SessionLogImp = { ...imp, sessionLogsDir: join(ctx.sessionLogsDir, 'returned') };

  const current = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(current.stream));

  logs.observe(returned, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  current.write('new');

  await waitFor(() => {
    expect(logs.listLogs(returned)[0]?.logEnd).toBe(3);
  });

  gate.release();

  await waitFor(() => {
    expect(first.state.finished).toBe(true);
  });

  logs.observe(returned, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(3);
  });

  current.write('+more');

  await waitFor(() => {
    expect(logs.listLogs(returned)[0]?.logEnd).toBe(8);
  });

  const [log] = logs.listLogs(returned);

  invariant(log);

  const closedBeforeDestroy = current.state.closed;

  logs.forgetImp(imp.id);

  expect(ctx.calls).toHaveLength(2);
  expect(closedBeforeDestroy).toBe(false);
  expect(log.state).toBe('live');
  expect(log.stopped).toBeUndefined();
  expect(current.state.closed).toBe(true);
});

test("it removes none of the imp's next life's logs for a limit check from before a destroy", async () => {
  const ctx = await setupTest();

  const gate = buildStubGenerationLogGate({ operation: 'append', call: 2 });

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 2048, impMaxBytes: 100, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
    store: { ...ctx.parts.store, createLog: gate.createLog },
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const first = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(first.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  first.write('a');
  first.write('x'.repeat(200));

  await gate.reached;

  logs.forgetImp(imp.id);

  rmSync(imp.sessionLogsDir, { recursive: true, force: true });

  logs.admitImp(imp.id);

  const planted = await createGenerationLog(
    {
      directory: join(imp.sessionLogsDir, 'b'.repeat(32)),
      segmentBytes: 1024,
      maxBytes: 2048,
      withRoom: (_bytes, write) => write(),
      now: () => 1,
      startTimer: ctx.timers.schedule,
    },
    {
      session: 'main',
      executionGeneration: 'b'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    },
  );

  ctx.stack.defer(() => {
    planted.abandon();
  });

  await planted.append(new TextEncoder().encode('p'.repeat(150)));
  await planted.finish({ end: 150, exitCode: 0 });

  gate.release();

  await waitFor(() => {
    expect(first.state.finished).toBe(true);
  });

  const plantedMeta = join(imp.sessionLogsDir, 'b'.repeat(32), 'meta.json');

  expect(existsSync(plantedMeta)).toBe(true);
});

test('it closes the tap of a next generation whose log cannot be made', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const first = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(first.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  first.drop();

  await waitFor(() => {
    expect(first.state.finished).toBe(true);
  });

  writeFileSync(join(imp.sessionLogsDir, 'b'.repeat(32)), '');

  const switched = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'b'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
      resume: { kind: 'generation_changed', executionGeneration: 'b'.repeat(32), firstOffset: 0 },
      previous: { executionGeneration: 'a'.repeat(32), end: 0, exitCode: 0 },
    }),
  );

  ctx.answers.push(() => Promise.resolve(switched.stream));

  const lines = captureImpdLogs();

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  expect(switched.state.closed).toBe(true);

  expect(
    logs.listLogs(imp).find((log) => log.executionGeneration === 'b'.repeat(32)),
  ).toBeUndefined();

  expect(lines).toStrictEqual([
    `WARNING impd.session session logs of imp imp-1: EEXIST: file already exists, mkdir '${join(imp.sessionLogsDir, 'b'.repeat(32))}'`,
  ]);
});

test('it taps a next generation again at the next look once its log can be made', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const first = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(first.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  first.drop();

  await waitFor(() => {
    expect(first.state.finished).toBe(true);
  });

  writeFileSync(join(imp.sessionLogsDir, 'b'.repeat(32)), '');

  const switched = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'b'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
      resume: { kind: 'generation_changed', executionGeneration: 'b'.repeat(32), firstOffset: 0 },
      previous: { executionGeneration: 'a'.repeat(32), end: 0, exitCode: 0 },
    }),
  );

  ctx.answers.push(() => Promise.resolve(switched.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  rmSync(join(imp.sessionLogsDir, 'b'.repeat(32)));

  const retried = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'b'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(retried.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'b'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(3);
  });

  expect(ctx.calls).toHaveLength(3);

  expect(logs.listLogs(imp).find((log) => log.executionGeneration === 'b'.repeat(32))?.state).toBe(
    'live',
  );
});

test('it never taps a deleted live log again after impd restarts', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  logs.removeLogs(imp, { session: 'main' });
  logs.forgetImp(imp.id);

  const restarted = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    restarted.forgetImp(imp.id);
  });

  restarted.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  expect(ctx.calls).toHaveLength(1);
  expect(restarted.listLogs(imp)).toStrictEqual([]);
});

test('it removes the tombstone of a deleted generation once the agent no longer lists it', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  logs.removeLogs(imp, { session: 'main' });

  const tombstone = join(imp.sessionLogsDir, '.deleted', 'a'.repeat(32));
  const isMarkedBefore = existsSync(tombstone);

  logs.observe(imp, []);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(2);
  });

  expect(isMarkedBefore).toBe(true);
  expect(existsSync(tombstone)).toBe(false);
});

test('#endImp closes the other logs and names the imp when one log fails to close', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tapA = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tapA.stream));

  const tapB = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'b'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tapB.stream));

  const lines = captureImpdLogs();

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
    buildMockAgentSession({
      name: 'other',
      executionGeneration: 'b'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  // a folder where the meta's next copy goes fails the closing write of the first log
  mkdirSync(join(ctx.sessionLogsDir, 'a'.repeat(32), 'meta.json.new'));

  await logs.endImp(imp);

  const metaDir = join(ctx.sessionLogsDir, 'b'.repeat(32));

  expect(readGenerationMeta(metaDir)?.state).toBe('ended');
  expect(lines).toContainEqual(expect.toInclude('session logs of imp imp-1: '));
});

test('#endImp closes the other logs when one log fails to load', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tapA = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tapA.stream));

  const tapB = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'b'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tapB.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
    buildMockAgentSession({
      name: 'other',
      executionGeneration: 'b'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  // a second service over the same folder, as after a restart, loads both live logs from disk
  const restarted = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 20_000,
    openTap: ctx.openTap,
  });

  ctx.stack.defer(() => {
    restarted.forgetImp(imp.id);
  });

  mkdirSync(join(ctx.sessionLogsDir, 'a'.repeat(32), 'meta.json.new'));

  const lines = captureImpdLogs();

  await restarted.endImp(imp);

  const metaDir = join(ctx.sessionLogsDir, 'b'.repeat(32));

  expect(readGenerationMeta(metaDir)?.state).toBe('ended');
  expect(lines).toContainEqual(expect.toInclude('session logs of imp imp-1: '));
});

test('#waitForCloses resolves only once a close that began before the imp was forgotten ends', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const gate = buildStubGenerationLogGate({ operation: 'finish', call: 1 });

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
    store: { ...ctx.parts.store, createLog: gate.createLog },
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tapA = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tapA.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  const ending = logs.endImp(imp);

  await gate.reached;

  logs.forgetImp(imp.id);

  const metaDir = join(ctx.sessionLogsDir, 'a'.repeat(32));

  const readStateOnceClosed = async () => {
    await logs.waitForCloses(imp.id);

    return readGenerationMeta(metaDir)?.state;
  };

  const reading = readStateOnceClosed();

  gate.release();

  const stateOnceClosed = await reading;

  await ending;

  expect(stateOnceClosed).toBe('ended');
});

test('#endImp closes a log that a recovery under way has yet to load', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  // a second service over the same folder, as after a restart, loads the live log from disk
  const restarted = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 20_000,
    openTap: ctx.openTap,
  });

  ctx.stack.defer(() => {
    restarted.forgetImp(imp.id);
  });

  // observing starts the recovery, which is still loading when the imp stops
  restarted.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    }),
  ]);

  await restarted.endImp(imp);

  const metaDir = join(ctx.sessionLogsDir, 'a'.repeat(32));

  expect(readGenerationMeta(metaDir)?.state).toBe('ended');
});

test('#sweep ends a log whose close failed, and a later recovery keeps all its output', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  const directory = join(ctx.sessionLogsDir, 'a'.repeat(32));
  const blocker = join(directory, 'meta.json.new');

  tap.write('counted on disk ');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(16);
  });

  fireNextTimer(ctx.timers);

  await waitFor(() => {
    expect(readGenerationMeta(directory)?.segments).toStrictEqual([{ start: 0, length: 16 }]);
  });

  tap.write('not counted yet!');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(32);
  });

  // a folder where the meta's next copy goes fails the closing write
  mkdirSync(blocker);

  await logs.endImp(imp);

  rmdirSync(blocker);

  const stopped: SessionLogImp = { ...imp, state: 'stopped' };

  await logs.sweep([stopped]);

  // a second service over the same folder, as after a restart, recovers what the disk holds
  const restarted = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
  });

  ctx.stack.defer(() => {
    restarted.forgetImp(imp.id);
  });

  await restarted.endImp(stopped);

  const read = await restarted.readLog(stopped, {
    session: 'main',
    executionGeneration: 'a'.repeat(32),
    from: 0,
  });

  invariant(!isRefused(read));

  const text = await read.data.text();

  expect(text).toBe('counted on disk not counted yet!');
  expect(readGenerationMeta(directory)?.state).toBe('ended');
});

test('#sweep ends a log of a running imp whose close failed, with its exit code', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  const directory = join(ctx.sessionLogsDir, 'a'.repeat(32));
  const blocker = join(directory, 'meta.json.new');

  mkdirSync(blocker);

  const lines = captureImpdLogs();

  tap.write('bye');
  tap.emitEvent({ type: 'exit', code: 3, signal: 0 });

  await waitFor(() => {
    expect(lines).toContainEqual(expect.toInclude('session logs of imp imp-1: '));
  });

  rmdirSync(blocker);

  await logs.sweep([imp]);

  expect(readGenerationMeta(directory)).toStrictEqual({
    version: 1,
    session: 'main',
    executionGeneration: 'a'.repeat(32),
    bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    startedAt: 10_000,
    origin: 0,
    segments: [{ start: 0, length: 3 }],
    state: 'ended',
    endedAt: 10_000,
    end: 3,
    exitCode: 3,
  });
});

test('#listLogs lists a log whose close failed as ended', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  const directory = join(ctx.sessionLogsDir, 'a'.repeat(32));
  const blocker = join(directory, 'meta.json.new');

  mkdirSync(blocker);

  await logs.endImp(imp);

  expect(logs.listLogs(imp)).toStrictEqual([
    {
      session: 'main',
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      state: 'ended',
      logStart: 0,
      logEnd: 0,
      bytes: 0,
      complete: false,
      startedAt: new Date(10_000),
      endedAt: new Date(10_000),
    },
  ]);
});

test('#sweep forgets a log whose folder went after its close failed', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  const directory = join(ctx.sessionLogsDir, 'a'.repeat(32));
  const blocker = join(directory, 'meta.json.new');

  mkdirSync(blocker);

  await logs.endImp(imp);

  rmSync(directory, { recursive: true });

  const lines = captureImpdLogs();

  await logs.sweep([imp]);

  expect(lines).toStrictEqual([]);
  expect(existsSync(directory)).toBe(false);
});

test('#sweep leaves the logs of a forgotten imp whose close failed alone', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  const directory = join(ctx.sessionLogsDir, 'a'.repeat(32));
  const blocker = join(directory, 'meta.json.new');

  mkdirSync(blocker);

  await logs.endImp(imp);

  rmdirSync(blocker);

  logs.forgetImp(imp.id);

  await logs.sweep([imp]);

  expect(readGenerationMeta(directory)?.state).toBe('live');
});

test('#removeLogs deletes a log whose close failed', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  ctx.stack.defer(() => {
    logs.forgetImp(imp.id);
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  const directory = join(ctx.sessionLogsDir, 'a'.repeat(32));
  const blocker = join(directory, 'meta.json.new');

  mkdirSync(blocker);

  await logs.endImp(imp);

  logs.removeLogs(imp, { session: 'main' });

  const refused = await logs.readLog(imp, {
    session: 'main',
    executionGeneration: 'a'.repeat(32),
    from: 0,
  });

  expect(refused).toMatchObject({ code: 'NOT_FOUND' });
});

test('#stop resolves only once an end that began before it is written', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const gate = buildStubGenerationLogGate({ operation: 'finish', call: 1 });

  ctx.stack.defer(gate.release);

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    store: { ...ctx.parts.store, createLog: gate.createLog },
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  tap.write('hello');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(5);
  });

  const ending = logs.endImp({ ...imp, state: 'stopped' });

  await gate.reached;

  const stopping = logs.stop();

  gate.release();

  await stopping;

  const meta = readGenerationMeta(join(ctx.sessionLogsDir, 'a'.repeat(32)));

  expect(meta?.state).toBe('ended');

  await ending;
});

test('#stop closes the file of a log whose end could not be written', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  tap.write('hello');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(5);
  });

  const directory = join(ctx.sessionLogsDir, 'a'.repeat(32));

  mkdirSync(join(directory, 'meta.json.new'));

  await logs.endImp({ ...imp, state: 'stopped' });
  await logs.stop();

  await waitFor(() => {
    const open = readdirSync('/proc/self/fd', { withFileTypes: true })
      .filter((entry) => existsSync(join('/proc/self/fd', entry.name)))
      .map((entry) => readlinkSync(join('/proc/self/fd', entry.name)));

    expect(open).not.toContain(join(directory, '0.seg'));
  });
});

test('#stop waits for a log that is being created, taps nothing and keeps its folder', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const gate = buildStubGenerationLogGate({ operation: 'create', call: 1 });

  ctx.stack.defer(gate.release);

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    store: { ...ctx.parts.store, createLog: gate.createLog },
  });

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await gate.reached;

  const stopping = logs.stop();

  gate.release();

  await stopping;

  const meta = readGenerationMeta(join(ctx.sessionLogsDir, 'a'.repeat(32)));

  expect({ state: meta?.state, taps: ctx.calls }).toStrictEqual({ state: 'live', taps: [] });
});

test('#observe opens no log after a stop', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  await logs.stop();

  const session = buildMockAgentSession({
    name: 'main',
    executionGeneration: 'a'.repeat(32),
    bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    log: true,
  });

  logs.observe(imp, [session]);

  // a refused observe reports nothing, so this wait is for a later call that does
  logs.tapNow({ ...imp, id: 'imp-2' }, session);

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  expect({ hasFolder: existsSync(ctx.sessionLogsDir), taps: ctx.calls }).toStrictEqual({
    hasFolder: false,
    taps: [],
  });
});

test('#tapNow opens no log after a stop', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    onLookDone: ctx.onLookDone,
  });

  await logs.stop();

  logs.tapNow(
    imp,
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  );

  await waitFor(() => {
    expect(ctx.looks.done).toBe(1);
  });

  expect({ hasFolder: existsSync(ctx.sessionLogsDir), taps: ctx.calls }).toStrictEqual({
    hasFolder: false,
    taps: [],
  });
});

test('#stop lets an end finish that still checks its imp', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  tap.write('hello');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(5);
  });

  const check = Promise.withResolvers<boolean>();
  const ending = logs.endImp({ ...imp, state: 'stopped', checkEnd: () => check.promise });
  const stopping = logs.stop();

  check.resolve(true);

  await stopping;

  const meta = readGenerationMeta(join(ctx.sessionLogsDir, 'a'.repeat(32)));

  expect(meta?.state).toBe('ended');

  await ending;
});

test('#stop writes how far a log got while the creation of another hangs', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const gate = buildStubGenerationLogGate({ operation: 'create', call: 2 });

  ctx.stack.defer(gate.release);

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
    store: { ...ctx.parts.store, createLog: gate.createLog },
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  const session = buildMockAgentSession({
    name: 'main',
    executionGeneration: 'a'.repeat(32),
    bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
    log: true,
  });

  logs.observe(imp, [session]);
  tap.write('hello');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(5);
  });

  logs.observe(imp, [
    session,
    buildMockAgentSession({
      name: 'other',
      executionGeneration: 'b'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  await gate.reached;

  const stopping = logs.stop();

  await waitFor(() => {
    const meta = readGenerationMeta(join(ctx.sessionLogsDir, 'a'.repeat(32)));

    expect(meta).toMatchObject({ state: 'live', segments: [{ start: 0, length: 5 }] });
  });

  gate.release();

  await stopping;
});

test('#stop writes how far a live log got, and closes its tap and its file', async () => {
  const ctx = await setupTest();

  const imp: SessionLogImp = {
    id: 'imp-1',
    state: 'running',
    dial: dialStubAgent('/nonexistent/vsock.sock'),
    sessionLogsDir: ctx.sessionLogsDir,
  };

  const logs = createSessionLogs({
    limits: { generationMaxBytes: 1024, impMaxBytes: 4096, impMaxLive: 8, maxAgeMs: 1000 },
    ...ctx.parts,
    now: () => 10_000,
    openTap: ctx.openTap,
  });

  const tap = buildStubTapStream(
    buildMockSessionOutput({
      executionGeneration: 'a'.repeat(32),
      bootID: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      bufferStart: 0,
      end: 0,
      offset: 0,
    }),
  );

  ctx.answers.push(() => Promise.resolve(tap.stream));

  logs.observe(imp, [
    buildMockAgentSession({
      name: 'main',
      executionGeneration: 'a'.repeat(32),
      bootId: '4f3c0f86-8f8b-4c45-a3b4-8e1c1e9b0d11',
      log: true,
    }),
  ]);

  tap.write('hello');

  await waitFor(() => {
    expect(logs.listLogs(imp)[0]?.logEnd).toBe(5);
  });

  await logs.stop();

  const meta = readGenerationMeta(join(ctx.sessionLogsDir, 'a'.repeat(32)));

  expect(meta).toMatchObject({ state: 'live', segments: [{ start: 0, length: 5 }] });
  expect(tap.state.closed).toBeTrue();

  await waitFor(() => {
    const open = readdirSync('/proc/self/fd', { withFileTypes: true })
      .filter((entry) => existsSync(join('/proc/self/fd', entry.name)))
      .map((entry) => readlinkSync(join('/proc/self/fd', entry.name)));

    expect(open).not.toContain(join(ctx.sessionLogsDir, 'a'.repeat(32), '0.seg'));
  });
});
