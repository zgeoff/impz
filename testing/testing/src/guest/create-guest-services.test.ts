import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { once } from 'node:events';
import { Socket } from 'node:net';
import { create } from '@bufbuild/protobuf';
import type { MessageInitShape } from '@bufbuild/protobuf';
import {
  ErrorResponseSchema,
  RequestSchema,
  buildFrameDecoder,
  decodeMessageFrame,
} from '@impz/agent-protocol';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { startTestImpd } from '../start-test-impd';
import type { TestExec, TestExecHandler } from '../types';
import { createGuestServices } from './create-guest-services';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const runs: TestExec[] = [];

  const handler: { current: TestExecHandler } = {
    current: async (run) => {
      await once(run.closed, 'abort');

      return { code: 0 };
    },
  };

  const impd = await startTestImpd({
    guest: {
      exec: (run) => {
        runs.push(run);

        return handler.current(run);
      },
    },
  });

  stack.defer(impd.stop);

  await impd.seedImage('base');

  await createReadyImp(impd.client, { name: 'box', image: 'base' });

  return { client: impd.client, services: impd.client.services, runs, handler, stack };
}

test('it lists services in name order with defaults and hides the environment values', async () => {
  const impd = await startTestImpd();

  onTestFinished(impd.stop);

  await impd.seedImage('base');

  await createReadyImp(impd.client, { name: 'box', image: 'base' });

  await impd.client.services.add({ name: 'box', service: { name: 'web', argv: ['serve'] } });

  await impd.client.services.add({
    name: 'box',
    service: { name: 'db', argv: ['dbd'], user: 'root', env: ['PORT=4500'] },
  });

  const listed = await impd.client.services.list({ name: 'box' });

  expect(listed).toMatchObject({
    recorded: true,
    services: [
      { name: 'db', root: true, envKeys: ['PORT'], source: 'api' },
      { name: 'web', root: false, state: 'running', restart: 'always', restarts: 0 },
    ],
  });
});

test('it refuses a duplicate service', async () => {
  const ctx = await setupTest();

  const input = { name: 'box', service: { name: 'web', argv: ['serve'] } };

  await ctx.services.add(input);

  await expect(ctx.services.add(input)).rejects.toMatchObject({
    code: 'CONFLICT',
    data: { kind: 'service', name: 'web' },
  });
});

test('it stops the old process when replacing a service and runs the new definition', async () => {
  const ctx = await setupTest();

  await ctx.services.add({ name: 'box', service: { name: 'web', argv: ['serve'] } });

  await ctx.services.add({
    name: 'box',
    service: { name: 'web', argv: ['serve', 'dist'], cwd: '/srv', env: ['MODE=local'] },
    replace: true,
  });

  expect(ctx.runs[0]?.closed.aborted).toBeTrue();

  expect(ctx.runs[1]).toMatchObject({
    argv: ['serve', 'dist'],
    env: { MODE: 'local' },
    cwd: '/srv',
    user: 'dev',
  });
});

test('it reports the exit of a service with no automatic restart', async () => {
  const ctx = await setupTest();

  ctx.handler.current = () => ({ code: 4 });

  await ctx.services.add({
    name: 'box',
    service: { name: 'build', argv: ['compile'], restart: 'never' },
  });

  const listed = await ctx.services.list({ name: 'box' });

  expect(listed.services).toMatchObject([
    { state: 'exited', pid: null, restarts: 0, lastExit: { code: 4, signal: null } },
  ]);
});

test('it keeps the last lines of both output streams after removing a service', async () => {
  const ctx = await setupTest();

  ctx.handler.current = (run) => {
    run.stdout.write('started\nready\n');
    run.stderr.write('finished');

    return { code: 0 };
  };

  await ctx.services.add({
    name: 'box',
    service: { name: 'build', argv: ['compile'], restart: 'on-failure' },
  });

  await ctx.services.remove({ name: 'box', service: 'build' });

  const logs = await ctx.services.logs({ name: 'box', service: 'build', lines: 2 });
  const events = await Array.fromAsync(logs);

  expect(events).toStrictEqual([{ type: 'log', service: 'build', text: 'ready\nfinished' }]);
});

test('it keeps a log follow open through a service restart', async () => {
  const ctx = await setupTest();

  ctx.handler.current = async (run) => {
    run.stdout.write(`run ${ctx.runs.length}\n`);

    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await ctx.services.add({ name: 'box', service: { name: 'web', argv: ['serve'] } });

  const logs = await ctx.services.logs({ name: 'box', service: 'web', follow: true });

  const iterator = logs[Symbol.asyncIterator]();

  ctx.stack.defer(async () => {
    await iterator.return?.();
  });

  await iterator.next();
  await ctx.services.restart({ name: 'box', service: 'web' });

  const next = await iterator.next();

  expect(next.value).toStrictEqual({
    type: 'log',
    service: 'web',
    text: 'run 2\n',
  });
});

test('it keeps a process through sleep and starts a new one on boot', async () => {
  const ctx = await setupTest();

  await ctx.services.add({ name: 'box', service: { name: 'web', argv: ['serve'] } });
  await ctx.client.imps.sleep({ name: 'box' });
  await ctx.client.imps.wake({ name: 'box' });
  await ctx.client.imps.stop({ name: 'box' });
  await ctx.client.imps.start({ name: 'box' });

  expect(ctx.runs.map((run) => run.closed.aborted)).toStrictEqual([true, false]);
});

test.each(['remove', 'restart'] as const)('it refuses to %s a missing service', async (call) => {
  const ctx = await setupTest();

  await expect(ctx.services[call]({ name: 'box', service: 'web' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'service', name: 'web' },
  });
});

test.each([
  { user: 'worker:', root: true },
  { user: ':dev', root: true },
  { user: 'dev:dev:0', root: true },
  { user: 'dev:missing', root: true },
  { user: 'missing', root: true },
  { user: '0:dev', root: true },
  { user: '1000:0', root: false },
  { user: 'dev:dev', root: false },
])('it reports root as $root for $user', async (row) => {
  const ctx = await setupTest();

  await ctx.services.add({
    name: 'box',
    service: { name: 'worker', argv: ['work'], user: row.user },
  });

  const listed = await ctx.services.list({ name: 'box' });

  expect(listed.services[0]?.root).toBe(row.root);
});

test('it resumes the remaining backoff after wake and stops retrying after success', async () => {
  const clock = createFakeClock();
  const runs: TestExec[] = [];

  const services = createGuestServices({
    imp: 'box',
    clock,
    handler: (run) => {
      runs.push(run);

      return { code: runs.length === 1 ? 1 : 0 };
    },
    allocatePid: () => 101,
    reportError: (error) => {
      throw error;
    },
  });

  onTestFinished(services.stop);

  const socket = new Socket();

  spyOn(socket, 'end').mockReturnValue(socket);

  onTestFinished(() => {
    socket.destroy();
  });

  services.handleRequest(
    socket,
    create(RequestSchema, {
      op: 'services.add',
      def: { name: 'worker', argv: ['run'], restart: 'on-failure' },
    }),
  );

  await waitFor(() => {
    expect(clock.delays).toStrictEqual([1000]);
  });

  clock.advance(300);
  services.sleep();
  clock.advance(60_000);
  services.wake();
  clock.advance(700);

  await waitFor(() => {
    expect(runs[1]?.closed.aborted).toBeTrue();
  });

  expect(clock.delays).toStrictEqual([1000, 700]);
});

test('it cancels a pending retry when the guest stops', async () => {
  const clock = createFakeClock();
  const started: number[] = [];

  const services = createGuestServices({
    imp: 'box',
    clock,
    handler: () => ({ code: 1 }),
    allocatePid: () => started.push(clock.now()),
    reportError: (error) => {
      throw error;
    },
  });

  onTestFinished(services.stop);

  const socket = new Socket();

  spyOn(socket, 'end').mockReturnValue(socket);

  services.handleRequest(
    socket,
    create(RequestSchema, {
      op: 'services.add',
      def: { name: 'worker', argv: ['work'] },
    }),
  );

  await waitFor(() => {
    expect(clock.delays).toStrictEqual([1000]);
  });

  services.stop();
  clock.advance(1000);

  expect(started).toHaveLength(1);
});

test('it preserves a removed service’s log on a copied disk without starting its program', async () => {
  const runs: string[] = [];

  const options = {
    imp: 'box',
    clock: createFakeClock(),
    handler: (run: TestExec) => {
      const command = run.argv.join(' ');

      runs.push(command);
      run.stdout.write(command);

      return { code: 0 };
    },
    allocatePid: () => 101,
    reportError: (error: unknown) => {
      throw error;
    },
  };

  const original = createGuestServices(options);

  onTestFinished(original.stop);

  const socket = new Socket();

  spyOn(socket, 'end').mockReturnValue(socket);

  original.handleRequest(
    socket,
    create(RequestSchema, { op: 'services.add', def: { name: 'old', argv: ['make'] } }),
  );

  original.handleRequest(
    socket,
    create(RequestSchema, { op: 'services.add', def: { name: 'web', argv: ['serve'] } }),
  );

  await waitFor(() => {
    expect(runs).toHaveLength(2);
  });

  original.handleRequest(socket, create(RequestSchema, { op: 'services.remove', service: 'old' }));

  const copy = createGuestServices({ ...options, imp: 'copy' });

  onTestFinished(copy.stop);

  copy.restore(original.snapshot());
  copy.start();

  await waitFor(() => {
    expect(runs).toStrictEqual(['make', 'serve', 'serve']);
  });

  const restored = copy.snapshot();
  const logs = restored.logs.map(([name, log]) => [name, new TextDecoder().decode(log.bytes)]);

  expect(logs).toStrictEqual([
    ['old', 'make'],
    ['web', 'serveserve'],
  ]);

  expect(original.snapshot().logs[1]?.[1].bytes).toHaveLength(5);
});

test.each<{ input: MessageInitShape<typeof RequestSchema>; code: string }>([
  { input: { op: 'services.add' }, code: 'BAD_REQUEST' },
  { input: { op: 'services.add', def: { name: 'web', argv: [] } }, code: 'BAD_REQUEST' },
  {
    input: { op: 'services.add', def: { name: 'web', argv: ['serve'], restart: 'once' } },
    code: 'BAD_REQUEST',
  },
  { input: { op: 'services.remove', service: '../web' }, code: 'BAD_REQUEST' },
  { input: { op: 'services.logs', service: 'web', lines: 100_001 }, code: 'BAD_REQUEST' },
  { input: { op: 'services.logs', service: 'missing' }, code: 'NO_SERVICE' },
])('it refuses a direct request for $input with $code', (row) => {
  const services = createGuestServices({
    imp: 'box',
    clock: createFakeClock(),
    handler: undefined,
    allocatePid: () => 101,
    reportError: () => {},
  });

  onTestFinished(services.stop);

  const socket = new Socket();

  const end = spyOn(socket, 'end').mockReturnValue(socket);

  services.handleRequest(socket, create(RequestSchema, row.input));

  const bytes: unknown = end.mock.calls[0]?.[0];

  invariant(bytes instanceof Uint8Array);

  const [frame] = buildFrameDecoder().push(bytes);

  invariant(frame);

  expect(decodeMessageFrame(ErrorResponseSchema, frame).error).toMatchObject({ code: row.code });
});
