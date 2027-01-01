import { expect, jest, onTestFinished, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { dirname } from 'node:path';
import { FRAME_TYPES, StartedSchema, encodeMessageFrame } from '@impz/agent-protocol';
import { buildSeedClaim } from '@impz/testing/stand-in/build-seed-claim';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { createFakeClock } from '@zgeoff/testing/clock';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { startHoldingVsock } from '../../../test-utils/vm/start-holding-vsock';
import { makeBuilderExec } from './make-builder-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {});

  await harness.createTestImage('ubuntu');

  const execClock = createFakeClock();

  const openBuilderExec = makeBuilderExec({
    openGuest: harness.imps.openGuest,
    startTimer: execClock.schedule,
  });

  return Object.assign(harness, { stack, execClock, openBuilderExec });
}

test("it keeps a builder exec open past 10 s for its agent's start", async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', kind: 'builder' });

  const requested = Promise.withResolvers<Socket>();

  await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket) => {
      requested.resolve(socket);
    },
    { stack: ctx.stack },
  );

  const opening = ctx.openBuilderExec(
    { id: imp.id, name: imp.name, project: null },
    { argv: ['docker', 'build', '.'], tty: false },
    buildSeedClaim(imp.id, imp.name, 'builder').token,
  );

  const socket = await requested.promise;

  ctx.execClock.advance(10_001);
  socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));

  const stream = await opening;

  ctx.stack.defer(() => {
    stream.close();
  });

  expect(stream.pid).toBe(9);
});

test('it counts a builder exec as a use of its imp until the exec closes', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', kind: 'builder' });

  await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
    },
    { stack: ctx.stack },
  );

  const stream = await ctx.openBuilderExec(
    { id: imp.id, name: imp.name, project: null },
    { argv: ['docker', 'build', '.'], tty: false },
    buildSeedClaim(imp.id, imp.name, 'builder').token,
  );

  const during = ctx.imps.tracker.count(imp.id, 'exec');

  stream.close();

  const after = ctx.imps.tracker.count(imp.id, 'exec');

  expect({ during, after }).toStrictEqual({ during: 1, after: 0 });
});

test('it gives up a builder exec when its agent sends no start within 30 s', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', kind: 'builder' });

  const requested = Promise.withResolvers<void>();

  await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    () => {
      requested.resolve();
    },
    { stack: ctx.stack },
  );

  const opening = ctx.openBuilderExec(
    { id: imp.id, name: imp.name, project: null },
    { argv: ['docker', 'build', '.'], tty: false },
    buildSeedClaim(imp.id, imp.name, 'builder').token,
  );

  await requested.promise;

  ctx.execClock.advance(30_000);

  await expect(opening).rejects.toThrow(/sent no exec start within 30000 ms$/u);

  expect(ctx.imps.tracker.count(imp.id)).toBe(0);
});

test('it lets a builder exec and a plain exec each wait 9 s for its agent to answer the connection', async () => {
  const ctx = await setupTest();
  const helper = await ctx.imps.createImp({ name: 'helper', kind: 'builder' });
  const imp = await ctx.imps.createImp({ name: 'dev' });

  const vsocks = await Promise.all(
    [helper, imp].map((record) =>
      startHoldingVsock(buildTestVmPaths(ctx.dataDir, record.id).vsockSocket, {
        connections: 1,
        stack: ctx.stack,
      }),
    ),
  );

  jest.useFakeTimers();

  onTestFinished(() => {
    jest.useRealTimers();
  });

  const builder = ctx.openBuilderExec(
    { id: helper.id, name: helper.name, project: null },
    { argv: ['docker', 'info'], tty: false },
    buildSeedClaim(helper.id, helper.name, 'builder').token,
  );

  const plain = ctx.imps.openExec('dev', { argv: ['true'], tty: false }, undefined);
  const settled = Promise.allSettled([builder, plain]);

  const held = await Promise.all(vsocks.map((vsock) => vsock.connected));

  jest.advanceTimersByTime(9000);

  for (const socket of held.flat()) {
    socket.write('OK 1\n');
    socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
  }

  const results = await settled;
  const builderStream = await builder;
  const plainStream = await plain;

  builderStream.close();
  plainStream.close();

  expect(results).toStrictEqual([
    { status: 'fulfilled', value: expect.objectContaining({ pid: 9 }) },
    { status: 'fulfilled', value: expect.objectContaining({ pid: 9 }) },
  ]);
});

test('it names the imp, the op and the stage when a builder exec waits 10 s for its agent in vain', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();

  const imp = await ctx.imps.createImp({ name: 'dev', kind: 'builder' });

  const vsock = await startHoldingVsock(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    connections: 1,
    stack: ctx.stack,
  });

  jest.useFakeTimers();

  onTestFinished(() => {
    jest.useRealTimers();
  });

  const opening = ctx.openBuilderExec(
    { id: imp.id, name: imp.name, project: null },
    { argv: ['docker', 'build', '.'], tty: false },
    buildSeedClaim(imp.id, imp.name, 'builder').token,
  );

  const settled = Promise.allSettled([opening]);

  await vsock.connected;

  jest.advanceTimersByTime(10_000);

  const [opened] = await settled;

  expect(opened).toStrictEqual({
    status: 'rejected',
    reason: expect.objectContaining({
      code: 'BAD_GATEWAY',
      message: expect.stringMatching(
        /^dev: the agent connection for docker failed: (?:vsock handshake timed out|agent connection timed out after 10000 ms) \((?:the dial was )?at the awaiting-ok stage after \d+ ms\)$/u,
      ),
    }),
  });

  expect(
    logs.filter((line) => line.includes('the agent connection for docker failed')),
  ).toStrictEqual([
    'WARNING impd.imps imp=dev the agent connection for docker failed at the awaiting-ok stage after 10000 ms',
  ]);
});

test('it names the imp, the op and the stage when a builder exec cannot connect to its agent', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', kind: 'builder' });

  const path = buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket;

  const server = createServer((socket) => {
    socket.end('FAILURE\n');
  });

  mkdirSync(dirname(path), { recursive: true });

  await new Promise<void>((resolve) => {
    server.listen(path, resolve);
  });

  ctx.stack.defer(() => {
    server.close();
  });

  const [opened] = await Promise.allSettled([
    ctx.openBuilderExec(
      { id: imp.id, name: imp.name, project: null },
      { argv: ['docker', 'build', '.'], tty: false },
      buildSeedClaim(imp.id, imp.name, 'builder').token,
    ),
  ]);

  expect(opened).toStrictEqual({
    status: 'rejected',
    reason: expect.objectContaining({
      code: 'BAD_GATEWAY',
      message: expect.stringMatching(
        /^dev: the agent connection for docker failed: vsock handshake refused: "FAILURE" \(at the awaiting-ok stage after \d+ ms\)$/u,
      ),
    }),
  });
});
