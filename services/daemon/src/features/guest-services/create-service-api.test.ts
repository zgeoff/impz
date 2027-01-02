import { expect, jest, mock, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import type { Socket } from 'node:net';
import { create } from '@bufbuild/protobuf';
import type { Request as AgentRequest } from '@impz/agent-protocol';
import {
  ErrorResponseSchema,
  FRAME_TYPES,
  LogCursorSchema,
  OKSchema,
  PingSchema,
  RequestSchema,
  ServiceDefSchema,
  ServicesListSchema,
  decodeMessageFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type { ImpClient } from '@impz/client';
import { readOperationsOfKind } from '@impz/durable';
import { awaitWhileAdvancing } from '@impz/shared/test-utils/await-while-advancing';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { readInBackground } from '@impz/shared/test-utils/read-in-background';
import { readNextDelayMs } from '@impz/shared/test-utils/read-next-delay-ms';
import { readQueuedText } from '@impz/shared/test-utils/read-queued-text';
import type { TestExec } from '@impz/testing';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import type { TestGuestStartOptions } from '@impz/testing/stand-in/vm/start-test-guest';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { buildOperationKiller } from '@impz/testing/test-utils/build-operation-killer';
import { readGuestReply } from '@impz/testing/test-utils/read-guest-reply';
import { wireGuestServiceDeps } from '@impz/testing/test-utils/wire-guest-service-deps';
import { ignoreRejection, toSettledResult, toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import type { FakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import { createServiceReads } from './create-service-reads';
import type { GuestDeps, ServiceAsk, ServiceCalls, ServiceLogStream } from './types';

interface ReadChanges {
  readonly followImps?: GuestDeps['followImps'];
  readonly logs?: ServiceCalls['logs'];

  // runs before each open of the guest, and after each list that it gives
  readonly beforeOpen?: () => Promise<void>;
  readonly afterList?: () => void;

  // aborts once the caller's token is gone
  readonly credential?: AbortSignal;
}

async function setupTest(
  options: Pick<TestImpdOptions, 'env' | 'frozenClockMs' | 'wrapDatabase'> & {
    customAgent?: boolean;
  } = {},
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(stack.disposeAsync.bind(stack));

  const runs: TestExec[] = [];

  const guest = {
    exec: async (run: TestExec) => {
      runs.push(run);

      await once(run.closed, 'abort');

      return { code: 0 };
    },
  };

  const requests: AgentRequest[] = [];

  const harness = await startTestImpd(stack, {
    ...options,
    ...(options.customAgent !== true && { guest }),
    onGuestRequest: (request) => {
      if (request.op.startsWith('services.')) {
        requests.push(request);
      }
    },
  });

  const writeOutput = (chunk: string | Uint8Array, command?: string) => {
    const run = runs.find((each) => command === undefined || each.argv[0] === command);

    invariant(run);

    run.stdout.write(chunk);
  };

  const getVsockPath = (id: string): string => {
    const path = harness.fake.findVsockPath(id);

    invariant(path !== null);

    return path;
  };

  // a guest whose answers the test can cut, hold and fail, in place of the one that the imp has
  const startOwnGuest = (id: string, changes: Readonly<TestGuestStartOptions> = {}) =>
    startTestGuest(getVsockPath(id), { exec: guest.exec, ...changes, stack });

  // a log whose text the guest has sent already; closing it takes none of that back
  const closedLogs: string[] = [];

  const buildLog = (service: string, texts: readonly string[]): ServiceLogStream => ({
    close: () => {
      closedLogs.push(service);
    },
    chunks: async function* chunks() {
      for (const text of texts) {
        yield await Promise.resolve({ kind: 'data', data: Buffer.from(text) });
      }
    },
  });

  // reads for one imp, on this impd and on the clock that the test moves
  const createReads = (impID: string, clock: FakeClock, changes: Readonly<ReadChanges> = {}) => {
    const imps = harness.impd.imps;

    const wired = wireGuestServiceDeps(
      {
        ...harness.impd.tableCore,
        readCredential: harness.impd.apiParts.readCredential,
        stopping: new AbortController().signal,
      },
      {
        runtime: {
          openGuest: imps.openGuest,
          findPaths: harness.impd.storage.resolveImpPaths,
        },
        readLegacyServices: () => Promise.resolve(undefined),
        clock,
      },
    );

    const reads = createServiceReads({
      ...wired,
      openGuest: async (...args) => {
        await changes.beforeOpen?.();

        return wired.openGuest(...args);
      },
      guest: {
        ...wired.guest,
        logs: changes.logs ?? wired.guest.logs,
        list: async (...args) => {
          const listed = await wired.guest.list(...args);

          changes.afterList?.();

          return listed;
        },
      },
      followImps: changes.followImps ?? wired.followImps,
      readSavedServices: () => Promise.resolve(undefined),
    });

    const credential = changes.credential ?? new AbortController().signal;
    const gone = buildRefused('UNAUTHORIZED', 'The token is gone.');

    const from: ServiceAsk = {
      caller: null,
      ask: {
        id: toTagged<ImpID>(impID),
        by: () => {
          const refused = credential.aborted ? gone : null;

          return Promise.resolve(refused);
        },
        signal: credential,
      },
    };

    const openLogs = (service: string | undefined) =>
      reads.openServiceLogs(from, { service, lines: 100, follow: true });

    return {
      listServices: () => reads.listServices(from),
      openLogs,
      openFollow: async (service: string) => {
        const stream = await openLogs(service);

        invariant(!isRefused(stream));

        stack.defer(async () => {
          await stream.return?.();
        });

        return stream;
      },
    };
  };

  // the services of an imp that have an address, each with the port that the address leads to
  const readPorts = async (impName: string) => {
    const imps = await harness.impd.tableCore.imps.listImps('shown');

    const imp = imps.find((each) => each.name === impName);

    return Object.entries(imp?.servicePorts ?? {}).map(([name, port]) => ({ name, port }));
  };

  return Object.assign(harness, {
    writeOutput,
    requests,
    stack,
    getVsockPath,
    startOwnGuest,

    // the guest loses a service that impd knows nothing of losing
    dropGuestService: (id: string, service: string) =>
      readGuestReply(getVsockPath(id), { op: 'services.remove', service }),
    buildLog,
    closedLogs,
    createReads,
    readPorts,
  });
}

test('it sends the agent the service an add names, its env values included', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['node', 'server.js'], env: ['PORT=3000', 'TOKEN=s3cret'] },
  });

  const added = ctx.requests
    .filter((request) => request.op === 'services.add')
    .map((request) => request.def);

  expect(added).toStrictEqual([
    create(ServiceDefSchema, {
      name: 'web',
      argv: ['node', 'server.js'],
      env: ['PORT=3000', 'TOKEN=s3cret'],
    }),
  ]);
});

test('it lists an added service with its command, its source, and only its env keys', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['node', 'server.js'], env: ['PORT=3000', 'TOKEN=s3cret'] },
  });

  const listed = await ctx.client.services.list({ name: 'dev' });

  expect(listed).toStrictEqual({
    services: [
      {
        name: 'web',
        state: 'running',
        pid: 101,
        restarts: 0,
        lastExit: null,
        argv: ['node', 'server.js'],
        envKeys: ['PORT', 'TOKEN'],
        cwd: null,
        user: null,
        restart: 'always',
        source: 'api',
        root: false,
      },
    ],
    recorded: true,
  });
});

test('it lists the last exit of a service, and names the signal that killed it', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.startOwnGuest(imp.id, { exec: () => ({ code: 0, signal: 9 }) });

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['serve'], restart: 'never' },
  });

  await waitFor(async () => {
    const listed = await ctx.client.services.list({ name: 'dev' });

    expect(listed.services).toStrictEqual([
      {
        name: 'web',
        state: 'exited',
        pid: null,
        restarts: 0,
        lastExit: { code: 137, signal: 'SIGKILL' },
        argv: ['serve'],
        envKeys: [],
        cwd: null,
        user: null,
        restart: 'never',
        source: 'api',
        root: false,
      },
    ]);
  });
});

test('it lists the last exit of a service that runs again', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const exits = [{ code: 0, signal: 9 }];

  await ctx.startOwnGuest(imp.id, {
    exec: async (run) => {
      const exit = exits.pop();

      if (exit === undefined) {
        await once(run.closed, 'abort');
      }

      return exit ?? { code: 0 };
    },
  });

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['serve'] } });

  await waitFor(
    async () => {
      const listed = await ctx.client.services.list({ name: 'dev' });

      expect(listed.services).toStrictEqual([
        {
          name: 'web',
          state: 'running',
          pid: expect.toBeNumber(),
          restarts: 1,
          lastExit: { code: 137, signal: 'SIGKILL' },
          argv: ['serve'],
          envKeys: [],
          cwd: null,
          user: null,
          restart: 'always',
          source: 'api',
          root: false,
        },
      ]);
    },
    { timeoutMs: 4000 },
  );
});

test('it refuses an add of a service that exists as CONFLICT', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });

  await expect(
    ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } }),
  ).rejects.toMatchObject({ code: 'CONFLICT', data: { kind: 'service', name: 'web' } });
});

test('it keeps an existing port when a replacement omits it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['httpd'] },
    port: 3000,
  });

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['httpd', '-v'] },
    replace: true,
  });

  const current = await ctx.client.services.list({ name: 'dev' });
  const ports = await ctx.readPorts('dev');

  expect([current.services[0]?.argv, ports[0]?.port]).toStrictEqual([['httpd', '-v'], 3000]);
});

test('it returns the agent’s refusal of a command as BAD_REQUEST', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  guest.failOp('services.add', { code: 'BAD_REQUEST', message: 'argv is bad' });

  await expect(
    ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('it refuses a remove of a service the agent lacks as NOT_FOUND', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await expect(ctx.client.services.remove({ name: 'dev', service: 'web' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'service', name: 'web' },
  });
});

test('it refuses a restart of a service the agent lacks as NOT_FOUND', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await expect(ctx.client.services.restart({ name: 'dev', service: 'web' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'service', name: 'web' },
  });
});

test.each([
  ['../x', 'a path'],
  ['a_b', 'an underscore'],
  ['a.b', 'a dot'],
  ['Web', 'a capital'],
  [`a${'b'.repeat(63)}`, '64 characters'],
])('it refuses the service name %s, with %s, before the agent', async (service) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const added = ctx.client.services.add({ name: 'dev', service: { name: service, argv: ['x'] } });

  await expect(added).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  expect(ctx.requests).toStrictEqual([]);
});

test('it refuses a remove of a service name with a slash before the agent', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const removed = ctx.client.services.remove({ name: 'dev', service: 'a/b' });

  await expect(removed).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  expect(ctx.requests).toStrictEqual([]);
});

test('it refuses an exec-scope add of a service that runs as root as FORBIDDEN', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const token = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  const exec = ctx.buildClient(token.secret);

  await expect(
    exec.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'], user: 'root' } }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const current = await ctx.client.services.list({ name: 'dev' });

  expect(current.services).toStrictEqual([]);
});

test('it refuses an exec-scope add when the image user defaults the service to root', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const agent = await startStubAgent(
    ctx.getVsockPath(imp.id),
    (socket) => {
      socket.end(
        encodeMessageFrame(FRAME_TYPES.response, ServicesListSchema, {
          services: [],
          imageUser: '0',
        }),
      );
    },
    { stack: ctx.stack },
  );

  const token = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  await expect(
    ctx.buildClient(token.secret).services.add({
      name: 'dev',
      service: { name: 'web', argv: ['httpd'] },
    }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });

  expect(agent.received.map((frame) => decodeMessageFrame(RequestSchema, frame).op)).toStrictEqual([
    'services.list',
  ]);
});

test('it adds, restarts and removes an exec-scope service that runs as the image user', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const token = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  const exec = ctx.buildClient(token.secret);

  await exec.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });
  await exec.services.add({ name: 'dev', service: { name: 'job', argv: ['job'], user: 'dev' } });
  await exec.services.restart({ name: 'dev', service: 'web' });
  await exec.services.remove({ name: 'dev', service: 'job' });

  const requests = [...ctx.requests];

  const current = await ctx.client.services.list({ name: 'dev' });

  expect(current.services.map((service) => service.name)).toStrictEqual(['web']);

  expect(requests.map((request) => request.op)).toStrictEqual([
    'services.list',
    'services.add-checked',
    'services.list',
    'services.add-checked',
    'services.list',
    'services.restart-checked',
    'services.list',
    'services.remove-checked',
  ]);
});

test.each([{ denial: 'SERVICE_FORBIDDEN', expected: 'FORBIDDEN' }])(
  'it preserves an exec-only add refusal $denial from the guest',
  async (example) => {
    const ctx = await setupTest({ customAgent: true });

    await ctx.createTestImage('base');

    ctx.fake.agent.version = '0.10.0';

    const imp = await createReadyImp(ctx.client, { name: 'dev' });

    const agent = await startStubAgent(
      ctx.getVsockPath(imp.id),
      (socket, frame) => {
        const request = decodeMessageFrame(RequestSchema, frame);

        if (request.op === 'services.list') {
          socket.end(
            encodeMessageFrame(FRAME_TYPES.response, ServicesListSchema, {
              services: [],
              imageUser: 'operator',
            }),
          );
        } else {
          socket.end(
            encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
              error: { code: example.denial, message: 'checked add refused' },
            }),
          );
        }
      },
      { stack: ctx.stack },
    );

    const token = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

    await expect(
      ctx.buildClient(token.secret).services.add({
        name: 'dev',
        service: { name: 'web', argv: ['httpd'] },
      }),
    ).rejects.toMatchObject({ code: example.expected });

    const sent = agent.received.map((frame) => decodeMessageFrame(RequestSchema, frame));

    expect(sent.map((request) => [request.op, request.serviceNonRoot])).toStrictEqual([
      ['services.list', undefined],
      ['services.add-checked', true],
    ]);
  },
);

test('it preserves a guest refusal to restart the current definition under exec authority', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const agent = await startStubAgent(
    ctx.getVsockPath(imp.id),
    (socket, frame) => {
      const request = decodeMessageFrame(RequestSchema, frame);

      if (request.op === 'services.list') {
        socket.end(
          encodeMessageFrame(FRAME_TYPES.response, ServicesListSchema, {
            services: [{ name: 'web', root: false }],
            imageUser: 'dev',
          }),
        );
      } else {
        socket.end(
          encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
            error: { code: 'SERVICE_FORBIDDEN', message: 'the definition needs manage' },
          }),
        );
      }
    },
    { stack: ctx.stack },
  );

  const token = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  await expect(
    ctx.buildClient(token.secret).services.restart({
      name: 'dev',
      service: 'web',
    }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const sent = agent.received.map((frame) => decodeMessageFrame(RequestSchema, frame));

  expect(sent.map((request) => [request.op, request.serviceNonRoot])).toStrictEqual([
    ['services.list', undefined],
    ['services.restart-checked', true],
  ]);
});

test('it refuses an exec-scope remove of a service that runs as root as FORBIDDEN', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'db', argv: ['postgres'], user: 'root' },
  });

  const token = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  const exec = ctx.buildClient(token.secret);

  await expect(exec.services.remove({ name: 'dev', service: 'db' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });

  const current = await ctx.client.services.list({ name: 'dev' });

  expect(current.services.map((service) => service.name)).toStrictEqual(['db']);
});

test('it refuses an exec-scope restart of a service that runs as root as FORBIDDEN', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'db', argv: ['postgres'], user: 'root' },
  });

  const token = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  const exec = ctx.buildClient(token.secret);

  await expect(exec.services.restart({ name: 'dev', service: 'db' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });

  expect(ctx.requests.map((request) => request.op)).not.toContain('services.restart');
});

test('it refuses an exec-scope replace of a service that runs as root as FORBIDDEN', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'db', argv: ['postgres'], user: 'root' },
  });

  const token = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  const exec = ctx.buildClient(token.secret);

  await expect(
    exec.services.add({ name: 'dev', service: { name: 'db', argv: ['postgres'] }, replace: true }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const current = await ctx.client.services.list({ name: 'dev' });

  expect(current.services.map((service) => service.user)).toStrictEqual(['root']);
});

test('it refuses an exec-scope restart of a service not started yet as FORBIDDEN', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.startOwnGuest(imp.id);

  const token = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  const exec = ctx.buildClient(token.secret);

  await expect(exec.services.restart({ name: 'dev', service: 'late' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
});

test('it refuses an add on an agent from before the services API as AGENT_OUTDATED', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.9.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.startOwnGuest(imp.id, { imageServices: [] });

  await expect(
    ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } }),
  ).rejects.toMatchObject({ code: 'AGENT_OUTDATED' });
});

test('it refuses an exec-scope restart on an agent from before the services API as AGENT_OUTDATED', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.9.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.startOwnGuest(imp.id, { imageServices: [] });

  const token = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  const exec = ctx.buildClient(token.secret);

  await expect(exec.services.restart({ name: 'dev', service: 'dockerd' })).rejects.toMatchObject({
    code: 'AGENT_OUTDATED',
  });
});

test('it lists the image’s services as root on an agent from before the services API', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.9.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.startOwnGuest(imp.id, {
    imageServices: [{ name: 'dockerd', state: 'running', pid: 212, restarts: 0 }],
  });

  const listed = await ctx.client.services.list({ name: 'dev' });

  expect(listed.services).toStrictEqual([
    {
      name: 'dockerd',
      argv: [],
      cwd: null,
      envKeys: [],
      user: null,
      restart: 'always',
      state: 'running',
      pid: 212,
      restarts: 0,
      lastExit: null,
      source: 'image',
      root: true,
    },
  ]);
});

test('it sends one service’s log, 100 lines by default', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });

  ctx.writeOutput('GET /\nGET /favicon.ico\n');

  const stream = await ctx.client.services.logs({ name: 'dev', service: 'web' });
  const events = await Array.fromAsync(stream);

  expect(events).toStrictEqual([
    { type: 'log', service: 'web', text: 'GET /\nGET /favicon.ico\n' },
  ]);

  expect(ctx.requests.at(-1)).toStrictEqual(
    create(RequestSchema, { op: 'services.logs', service: 'web', lines: 100, follow: false }),
  );
});

test('it shares 10 000 lines among every service’s log', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });
  await ctx.client.services.add({ name: 'dev', service: { name: 'db', argv: ['postgres'] } });

  const stream = await ctx.client.services.logs({ name: 'dev', lines: 100_000 });
  const events = await Array.fromAsync(stream);

  const asked = ctx.requests.filter((request) => request.op === 'services.logs');

  expect(events).toStrictEqual([]);
  expect(asked.map((request) => request.lines)).toStrictEqual([5000, 5000]);
});

test('it merges a follow of every service, and closes each when the reader stops', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });
  await ctx.client.services.add({ name: 'dev', service: { name: 'db', argv: ['postgres'] } });

  ctx.writeOutput('web line\n');
  ctx.writeOutput('db line\n', 'postgres');

  const stream = await ctx.client.services.logs({ name: 'dev', follow: true, lines: 5 });

  const iterator = stream[Symbol.asyncIterator]();

  const first = await iterator.next();
  const second = await iterator.next();

  expect(guest.countConnections()).toBe(2);

  await iterator.return?.();

  await waitFor(() => {
    expect(guest.countConnections()).toBe(0);
  });

  expect([first.value, second.value]).toIncludeSameMembers([
    { type: 'log', service: 'web', text: 'web line\n' },
    { type: 'log', service: 'db', text: 'db line\n' },
  ]);
});

test('it waits out a sleep in a follow without a wake, and goes on from its cursor', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });

  ctx.writeOutput('one\n');

  const before = await ctx.client.imps.get({ name: 'dev' });
  const stream = await ctx.client.services.logs({ name: 'dev', service: 'web', follow: true });

  const iterator = stream[Symbol.asyncIterator]();

  const one = await iterator.next();

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.writeOutput('two\n');

  // the follow looks again after a retry on impd's clock, which moves only when the test moves it
  const sleeping = await awaitWhileAdvancing(iterator.next(), () => {
    ctx.advance(500);
  });

  const asleep = await ctx.client.imps.get({ name: 'dev' });

  await ctx.client.imps.wake({ name: 'dev' });

  const awake = await awaitWhileAdvancing(iterator.next(), () => {
    ctx.advance(500);
  });

  const two = await iterator.next();

  ctx.writeOutput('three\n');

  const three = await iterator.next();

  await iterator.return?.();

  const resumed = ctx.requests.findLast((request) => request.op === 'services.logs');

  expect(one.value).toStrictEqual({ type: 'log', service: 'web', text: 'one\n' });
  expect(sleeping.value).toStrictEqual({ type: 'sleeping', state: 'sleeping' });
  expect(awake.value).toStrictEqual({ type: 'awake' });
  expect(two.value).toStrictEqual({ type: 'log', service: 'web', text: 'two\n' });
  expect(three.value).toStrictEqual({ type: 'log', service: 'web', text: 'three\n' });
  expect(asleep.state).toBe('sleeping');
  expect(asleep.lastActiveAt).toStrictEqual(before.lastActiveAt);
  expect(ctx.fake.wakes).toHaveLength(1);
  expect(resumed?.cursor).toStrictEqual(create(LogCursorSchema, { inode: 1, offset: 4 }));
});

// oRPC's keepalive runs on its own setInterval, so fake timers run 400 s of a
// silent follow, past the 360 s that Bun's fetch waits for a byte.
test('it sends a keepalive comment every 5 s through a silent follow', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });
  await ctx.client.imps.sleep({ name: 'dev' });

  jest.useFakeTimers();

  onTestFinished(() => {
    jest.useRealTimers();
  });

  const response = await ctx.impd.api.app.handle(
    new Request('http://impd.test/rpc/services/logs', {
      method: 'POST',
      headers: { authorization: `Bearer ${TEST_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ json: { name: 'dev', service: 'web', follow: true } }),
    }),
  );

  invariant(response.body);

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();

  onTestFinished(() => reader.cancel());

  const opened = { text: '' };

  while (!opened.text.includes('"sleeping"')) {
    const chunk = await reader.read();

    invariant(!chunk.done, 'the service follow ended before its sleeping marker');

    opened.text += chunk.value;
  }

  const frames = await Array.fromAsync({ length: 80 }, async (_, slot) => {
    const reading = reader.read();

    await jest.advanceTimersByTimeAsync(4999);

    const before = Bun.peek.status(reading);

    await jest.advanceTimersByTimeAsync(1);

    invariant(
      Bun.peek.status(reading) !== 'pending',
      `the stream missed keepalive ${slot + 1} of 80`,
    );

    const frame = await reading;

    return { before, value: frame.value };
  });

  jest.useRealTimers();

  const surplus = await readQueuedText(reader, 1000);

  expect(frames).toStrictEqual(
    Array.from({ length: 80 }, () => ({ before: 'pending', value: ': \n\n' })),
  );

  expect(surplus).toBe('');
});

test('it leaves the imp asleep when a follow that a sleep cut looks again after 5 s', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });

  ctx.writeOutput('one\n');

  const timers = createFakeClock();

  const stream = await ctx.createReads(imp.id, timers).openFollow('web');
  const one = await stream.next();

  await ctx.client.imps.sleep({ name: 'dev' });

  const cut = stream.next();

  guest.cutConnections();

  await waitFor(() => {
    expect(timers.countPending()).toBe(1);
  });

  fireNextTimer(timers);

  const sleeping = await cut;

  const waiting = stream.next();

  await waitFor(() => {
    expect(timers.countPending()).toBe(1);
  });

  const recheckMs = readNextDelayMs(timers);

  fireNextTimer(timers);

  // it waits again only once it has looked
  await waitFor(() => {
    expect(timers.countPending()).toBe(1);
  });

  const after = await ctx.client.imps.get({ name: 'dev' });

  await ctx.client.imps.remove({ name: 'dev' });

  const last = await waiting;

  expect(one.value).toStrictEqual({ type: 'log', service: 'web', text: 'one\n' });
  expect(sleeping.value).toStrictEqual({ type: 'sleeping', state: 'sleeping' });
  expect(last).toMatchObject({ done: true, value: { kind: 'refused', code: 'NOT_FOUND' } });
  expect(recheckMs).toBe(5000);
  expect(after.state).toBe('sleeping');
  expect(ctx.fake.wakes).toStrictEqual([]);
});

test('it leaves a sleeping imp asleep through a follow', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });
  await ctx.client.imps.sleep({ name: 'dev' });

  const stream = await ctx.client.services.logs({ name: 'dev', service: 'web', follow: true });

  const iterator = stream[Symbol.asyncIterator]();

  const first = await iterator.next();

  await iterator.return?.();

  const after = await ctx.client.imps.get({ name: 'dev' });

  expect(first.value).toStrictEqual({ type: 'sleeping', state: 'sleeping' });
  expect(after.state).toBe('sleeping');
  expect(ctx.fake.wakes).toStrictEqual([]);
});

test('it lists a sleeping imp’s services as its sleep recorded them, and wakes nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });
  await ctx.client.imps.sleep({ name: 'dev' });

  const asleep = await ctx.client.services.list({ name: 'dev' });
  const after = await ctx.client.imps.get({ name: 'dev' });

  expect(asleep.services.map((service) => [service.name, service.state])).toStrictEqual([
    ['web', 'running'],
  ]);

  expect(asleep.recorded).toBe(true);
  expect(after.state).toBe('sleeping');
  expect(ctx.fake.wakes).toStrictEqual([]);
});

test('it refuses a list of a stopped imp’s services as INVALID_STATE', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  await expect(ctx.client.services.list({ name: 'dev' })).rejects.toMatchObject({
    code: 'INVALID_STATE',
  });
});

test('it refuses a list of a sleeping imp that stops before its guest is tried', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const listed = await ctx
    .createReads(imp.id, createFakeClock(), {
      beforeOpen: async () => {
        await ctx.client.imps.stop({ name: 'dev' });
      },
    })
    .listServices();

  expect(listed).toMatchObject({ code: 'INVALID_STATE', data: { state: 'stopped' } });
});

test('it refuses a list of an imp that a failed wake left parked as PARKED', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.queue('wake', 'fail');
  ctx.fake.queue('wakeKill', 'fail');

  await expect(ctx.client.imps.wake({ name: 'dev' })).toReject();

  await expect(ctx.client.services.list({ name: 'dev' })).rejects.toMatchObject({
    code: 'PARKED',
  });
});

test('it lists no services, and says it recorded none, for a sleep the agent gave no list', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });

  guest.failOp('services.list', { code: 'INTERNAL', message: 'no list' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const asleep = await ctx.client.services.list({ name: 'dev' });

  expect(asleep).toStrictEqual({ services: [], recorded: false });
});

test.each([
  { cut: 'before', command: 'original', port: 3000 },
  { cut: 'after', command: 'replacement', port: 8080 },
] as const)(
  'it shows an unsettled address through a sleep without a service list after a cut $cut application',
  async (example) => {
    const ctx = await setupTest({ customAgent: true });

    await ctx.createTestImage('base');

    ctx.fake.agent.version = '0.10.0';

    const imp = await createReadyImp(ctx.client, { name: 'dev' });
    const guest = await ctx.startOwnGuest(imp.id);

    await ctx.client.services.add({
      name: imp.name,
      service: { name: 'admin', argv: ['admin'] },
      port: 9000,
    });

    await ctx.client.services.add({
      name: imp.name,
      service: { name: 'web', argv: ['original'] },
      port: 3000,
    });

    guest.cutNextServiceChange(example.cut);

    await expect(
      ctx.client.services.add({
        name: imp.name,
        service: { name: 'web', argv: ['replacement'] },
        port: 8080,
        replace: true,
      }),
    ).rejects.toThrow();

    const repairList = guest.failOp('services.list', { code: 'INTERNAL', message: 'no list' });

    await ctx.client.imps.sleep({ name: imp.name });

    const guestCalls = guest.requests.length;

    const asleep = await ctx.client.services.list({ name: imp.name });
    const state = await ctx.client.imps.get({ name: imp.name });

    expect({
      asleep,
      state: state.state,
      guestCalls: guest.requests.slice(guestCalls),
      wakes: ctx.fake.wakes,
    }).toStrictEqual({
      asleep: {
        services: [],
        recorded: false,
        addressesWithoutService: [{ name: 'web', port: 8080, isUnsettled: true }],
      },
      state: 'sleeping',
      guestCalls: [],
      wakes: [],
    });

    await expect(ctx.impd.imps.checkMovable(imp.id)).resolves.toMatchObject({ code: 'BUSY' });

    repairList();

    await ctx.client.imps.wake({ name: imp.name });

    const list = await ctx.client.services.list({ name: imp.name });
    const ports = await ctx.readPorts(imp.name);

    const web = list.services.find((service) => service.name === 'web');

    expect({
      command: web?.argv,
      pending: web?.isUnsettled,
      port: ports.find((service) => service.name === 'web')?.port,
      unmatched: list.addressesWithoutService,
    }).toStrictEqual({
      command: [example.command],
      pending: undefined,
      port: example.port,
      unmatched: undefined,
    });
  },
);

test('it lists a cut add of a sleeping imp as unsettled, and wakes nothing', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  guest.cutNextServiceChange('before');

  await toSettledResult(
    ctx.client.services.add({
      name: imp.name,
      service: { name: 'web', argv: ['httpd'] },
      port: 3000,
    }),
  );

  await ctx.client.imps.sleep({ name: imp.name });

  const guestCalls = guest.requests.length;

  const asleep = await ctx.client.services.list({ name: imp.name });
  const state = await ctx.client.imps.get({ name: imp.name });

  expect({
    asleep,
    state: state.state,
    guestCalls: guest.requests.slice(guestCalls),
    wakes: ctx.fake.wakes,
  }).toStrictEqual({
    asleep: {
      services: [],
      recorded: true,
      addressesWithoutService: [{ name: 'web', port: 3000, isUnsettled: true }],
    },
    state: 'sleeping',
    guestCalls: [],
    wakes: [],
  });
});

test('it keeps a character that a sleep splits whole in a follow', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });

  ctx.writeOutput(new Uint8Array([0x61, 0xc3]));

  const stream = await ctx.client.services.logs({ name: 'dev', service: 'web', follow: true });

  const iterator = stream[Symbol.asyncIterator]();

  const first = await iterator.next();

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.writeOutput(new Uint8Array([0xa9, 0x0a]));

  // the follow looks again after a retry on impd's clock, which moves only when the test moves it
  const sleeping = await awaitWhileAdvancing(iterator.next(), () => {
    ctx.advance(500);
  });

  await ctx.client.imps.wake({ name: 'dev' });

  const awake = await awaitWhileAdvancing(iterator.next(), () => {
    ctx.advance(500);
  });

  const rest = await iterator.next();

  await iterator.return?.();

  expect(first.value).toStrictEqual({ type: 'log', service: 'web', text: 'a' });
  expect(sleeping.value).toStrictEqual({ type: 'sleeping', state: 'sleeping' });
  expect(awake.value).toStrictEqual({ type: 'awake' });
  expect(rest.value).toStrictEqual({ type: 'log', service: 'web', text: 'é\n' });
});

test('it looks again after the short retry, not the long recheck, while a lifecycle step holds a running imp', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });

  const timers = createFakeClock();

  const stream = await ctx.createReads(imp.id, timers).openFollow('web');

  const release = Promise.withResolvers<void>();
  const ask = { id: imp.id, by: 'impd' } as const;
  const held = ctx.impd.imps.withImp(ask, () => release.promise);

  guest.cutConnections();

  const pausing = stream.next();

  await waitFor(() => {
    expect(readNextDelayMs(timers)).not.toBeNull();
  });

  fireNextTimer(timers);

  const paused = await pausing;

  const resuming = stream.next();

  await waitFor(() => {
    expect(readNextDelayMs(timers)).not.toBeNull();
  });

  expect(timers.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(timers);

  release.resolve();

  await held;

  fireNextTimer(timers);

  const resumed = await resuming;

  expect(paused.value).toStrictEqual({ type: 'sleeping', state: 'running' });
  expect(pendingMs).toBe(500);
  expect(resumed.value).toStrictEqual({ type: 'awake' });
});

test('it says the imp sleeps when it goes to sleep after a step held it running', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });

  const timers = createFakeClock();

  const stream = await ctx.createReads(imp.id, timers).openFollow('web');

  const release = Promise.withResolvers<void>();
  const ask = { id: imp.id, by: 'impd' } as const;
  const held = ctx.impd.imps.withImp(ask, () => release.promise);

  guest.cutConnections();

  const pausing = stream.next();

  await waitFor(() => {
    expect(readNextDelayMs(timers)).not.toBeNull();
  });

  fireNextTimer(timers);

  const paused = await pausing;

  const sleeping = stream.next();

  await waitFor(() => {
    expect(readNextDelayMs(timers)).not.toBeNull();
  });

  release.resolve();

  await held;

  await ctx.client.imps.sleep({ name: 'dev' });

  fireNextTimer(timers);

  const asleep = await sleeping;

  expect(paused.value).toStrictEqual({ type: 'sleeping', state: 'running' });
  expect(asleep.value).toStrictEqual({ type: 'sleeping', state: 'sleeping' });
});

test('it says the imp stopped when it stops after a step held it running', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });

  const timers = createFakeClock();

  const stream = await ctx.createReads(imp.id, timers).openFollow('web');

  const release = Promise.withResolvers<void>();
  const ask = { id: imp.id, by: 'impd' } as const;
  const held = ctx.impd.imps.withImp(ask, () => release.promise);

  guest.cutConnections();

  const pausing = stream.next();

  await waitFor(() => {
    expect(readNextDelayMs(timers)).not.toBeNull();
  });

  fireNextTimer(timers);

  const paused = await pausing;

  const stopping = stream.next();

  await waitFor(() => {
    expect(readNextDelayMs(timers)).not.toBeNull();
  });

  release.resolve();

  await held;

  await ctx.client.imps.stop({ name: 'dev' });

  fireNextTimer(timers);

  const stopped = await stopping;

  expect(paused.value).toStrictEqual({ type: 'sleeping', state: 'running' });
  expect(stopped.value).toStrictEqual({ type: 'sleeping', state: 'stopped' });
});

test('it goes on with a follow when the wake’s event comes before the wake lets go', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });

  const timers = createFakeClock();

  // the test sends the follow its imp changes, so one can come while the imp's lock is held
  const listeners = new Set<Parameters<GuestDeps['followImps']>[1]>();

  const reads = ctx.createReads(imp.id, timers, {
    followImps: (_which, listener) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  });

  const stream = await reads.openFollow('web');

  await ctx.client.imps.sleep({ name: 'dev' });

  guest.cutConnections();

  const pausing = stream.next();

  await waitFor(() => {
    expect(readNextDelayMs(timers)).not.toBeNull();
  });

  fireNextTimer(timers);

  const asleep = await pausing;

  const waking = stream.next();

  await waitFor(() => {
    expect(timers.countPending()).toBe(1);
    expect(readNextDelayMs(timers)).toBe(5000);
  });

  await ctx.client.imps.wake({ name: 'dev' });

  const [awakeImp] = await ctx.impd.tableCore.imps.listImps('all');

  invariant(awakeImp);

  const pendingMs = await ctx.impd.imps.withImp({ id: awakeImp.id, by: 'impd' }, () => {
    for (const listener of listeners) {
      listener({ before: null, after: awakeImp });
    }

    return waitFor(() => {
      expect(timers.countPending()).toBe(1);
      expect(readNextDelayMs(timers)).toBe(500);

      return readNextDelayMs(timers);
    });
  });

  fireNextTimer(timers);

  const awake = await waking;

  expect(asleep.value).toStrictEqual({ type: 'sleeping', state: 'sleeping' });
  expect(pendingMs).toBe(500);
  expect(awake.value).toStrictEqual({ type: 'awake' });
});

test('it ends a follow with the error once its log fails to open five times in a row', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });

  ctx.writeOutput('one\n');

  const timers = createFakeClock();

  const stream = await ctx.createReads(imp.id, timers).openFollow('web');
  const first = await stream.next();

  guest.failOp('services.logs', { code: 'INTERNAL', message: 'no log' });
  guest.cutConnections();

  const reading = readInBackground(stream);

  await waitFor(() => {
    fireNextTimer(timers);

    expect(guest.requests.filter((request) => request.op === 'services.logs')).toHaveLength(6);
  });

  const ended = await reading.ended;

  const opens = guest.requests.filter((request) => request.op === 'services.logs');

  expect(first.value).toStrictEqual({ type: 'log', service: 'web', text: 'one\n' });
  expect(ended).toMatchObject({ code: 'INTERNAL' });
  expect(reading.items).toStrictEqual([]);
  expect(opens).toHaveLength(6);
});

test('it lets a list wait out a step that holds a running imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });

  const timers = createFakeClock();
  const release = Promise.withResolvers<void>();
  const ask = { id: imp.id, by: 'impd' } as const;
  const held = ctx.impd.imps.withImp(ask, () => release.promise);
  const listing = ctx.createReads(imp.id, timers).listServices();

  await waitFor(() => {
    expect(readNextDelayMs(timers)).not.toBeNull();
  });

  release.resolve();

  await held;

  const listed = await listing;

  expect(listed).toMatchObject({ recorded: true, services: [{ name: 'web' }] });
  expect(timers.countPending()).toBe(0);
});

test('it refuses a list as INVALID_STATE once a step holds a running imp past 10 s', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const timers = createFakeClock();
  const release = Promise.withResolvers<void>();
  const ask = { id: imp.id, by: 'impd' } as const;
  const held = ctx.impd.imps.withImp(ask, () => release.promise);

  ctx.stack.defer(async () => {
    release.resolve();

    await held;
  });

  const listing = ctx.createReads(imp.id, timers).listServices();

  await waitFor(() => {
    expect(readNextDelayMs(timers)).toBe(10_000);
  });

  timers.advance(10_000);

  const refused = await listing;

  expect(refused).toMatchObject({
    kind: 'refused',
    code: 'INVALID_STATE',
    data: { state: 'running' },
  });
});

test('it refuses a list as INVALID_STATE once the impd clock passes 10 s while a step holds a running imp', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 0, 1) });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const release = Promise.withResolvers<void>();
  const ask = { id: imp.id, by: 'impd' } as const;
  const held = ctx.impd.imps.withImp(ask, () => release.promise);

  ctx.stack.defer(async () => {
    release.resolve();

    await held;
  });

  const listing = ctx.client.services.list({ name: 'dev' });

  // each step is a quarter of the wait, so the listing has begun to wait before the clock passes
  // it; the timeout is shorter than the 500 ms retry, so a wall-clock retry never ends the wait
  const [settled] = await awaitWhileAdvancing(
    Promise.allSettled([listing]),
    () => {
      ctx.advance(2500);
    },
    { timeoutMs: 400 },
  );

  expect(settled).toMatchObject({ status: 'rejected', reason: { code: 'INVALID_STATE' } });
});

test('it reports that the imp was removed while following logs', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });
  await ctx.client.imps.sleep({ name: 'dev' });

  const stream = await ctx.client.services.logs({ name: 'dev', service: 'web', follow: true });

  const reading = readInBackground(stream);

  await waitFor(() => {
    expect(reading.items).not.toBeEmpty();
  });

  await ctx.client.imps.remove({ name: 'dev' });

  const ended = await reading.ended;

  expect(ended).toMatchObject({ code: 'NOT_FOUND' });
  expect(reading.items).toStrictEqual([{ type: 'sleeping', state: 'sleeping' }]);
});

test('it ends a follow as UNAUTHORIZED, and reads no more of the log, once its token is gone', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });
  await ctx.client.imps.sleep({ name: 'dev' });

  const token = await ctx.client.tokens.create({ name: 'reader', scope: 'exec' });

  const stream = await ctx
    .buildClient(token.secret)
    .services.logs({ name: 'dev', service: 'web', follow: true });

  const reading = readInBackground(stream);

  await waitFor(() => {
    expect(reading.items).not.toBeEmpty();
  });

  await ctx.client.tokens.remove({ name: 'reader' });
  await ctx.client.imps.wake({ name: 'dev' });

  const ended = await reading.ended;

  expect(ended).toMatchObject({ code: 'UNAUTHORIZED' });
  expect(reading.items).toStrictEqual([{ type: 'sleeping', state: 'sleeping' }]);
  expect(ctx.requests.filter((request) => request.op === 'services.logs')).toBeEmpty();
});

test('it ends a follow of a running imp as UNAUTHORIZED once its token is gone, and closes its log', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });

  ctx.writeOutput('one\n');

  const token = await ctx.client.tokens.create({ name: 'reader', scope: 'exec' });

  const stream = await ctx
    .buildClient(token.secret)
    .services.logs({ name: 'dev', service: 'web', follow: true });

  const reading = readInBackground(stream);

  await waitFor(() => {
    expect(reading.items).not.toBeEmpty();
  });

  expect(guest.countConnections()).toBe(1);

  await ctx.client.tokens.remove({ name: 'reader' });

  await waitFor(() => {
    expect(guest.countConnections()).toBe(0);
  });

  const ended = await reading.ended;

  expect(ended).toMatchObject({ code: 'UNAUTHORIZED' });
  expect(reading.items).toStrictEqual([{ type: 'log', service: 'web', text: 'one\n' }]);
});

test('it holds back what a follow has read already once its token is gone', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const token = new AbortController();

  const reads = ctx.createReads(imp.id, createFakeClock(), {
    credential: token.signal,
    logs: () => Promise.resolve(ctx.buildLog('web', ['one\n', 'two\n'])),
  });

  const stream = await reads.openFollow('web');
  const first = await stream.next();

  token.abort();

  const last = await stream.next();

  expect(first.value).toStrictEqual({ type: 'log', service: 'web', text: 'one\n' });
  expect(last.done).toBeTrue();
  expect(last.value).toMatchObject({ code: 'UNAUTHORIZED' });
});

test('it opens no further log once the token is gone, and closes those it opened', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({ name: 'dev', service: { name: 'api', argv: ['httpd'] } });
  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });

  const token = new AbortController();

  const logs = mock<ServiceCalls['logs']>((_opened, request) => {
    token.abort();

    return Promise.resolve(ctx.buildLog(request.service, []));
  });

  const opened = await ctx
    .createReads(imp.id, createFakeClock(), { credential: token.signal, logs })
    .openLogs(undefined);

  expect(opened).toMatchObject({ code: 'UNAUTHORIZED' });
  expect(logs).toHaveBeenCalledOnce();
  expect(ctx.closedLogs).toStrictEqual(['api']);
});

test('it refuses the logs of an imp without services when the token goes during the list', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const token = new AbortController();

  const opened = await ctx
    .createReads(imp.id, createFakeClock(), {
      credential: token.signal,
      afterList: () => {
        token.abort();
      },
    })
    .openLogs(undefined);

  expect(opened).toMatchObject({ code: 'UNAUTHORIZED' });
});

test('it ends a follow with restarting when impd restarts', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] } });

  ctx.writeOutput('one\n');

  const stream = await ctx.client.services.logs({ name: 'dev', service: 'web', follow: true });

  const reading = readInBackground(stream);

  await waitFor(() => {
    expect(reading.items).not.toBeEmpty();
  });

  await ctx.restartImpd();

  const ended = await reading.ended;

  expect(ended).toBeNull();

  expect(reading.items).toStrictEqual([
    { type: 'log', service: 'web', text: 'one\n' },
    { type: 'restarting' },
  ]);
});

test('it gives a service with a port a URL of its own, and leaves the imp’s as it was', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev', project: 'shop' });

  await ctx.client.services.add({
    name: imp.id,
    service: { name: 'web', argv: ['httpd'] },
    port: 3000,
  });

  const urls = await ctx.client.imps.url({ name: imp.id });

  expect(urls).toStrictEqual({
    addresses: [
      { kind: 'local', url: imp.url, service: null },
      { kind: 'local', url: imp.url.replace('dev--shop', 'web--dev--shop'), service: 'web' },
    ],
  });
});

test('it refuses a port whose address an imp holds, and starts no service', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });
  await createReadyImp(ctx.client, { name: 'web--dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const added = ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['httpd'] },
    port: 3000,
  });

  await expect(added).rejects.toMatchObject({
    code: 'CONFLICT',
    message:
      'service web of imp dev would share the address web--dev with imp web--dev; choose another service or imp name',
  });

  const current = await ctx.client.imps.get({ name: 'dev' });

  expect([
    current.state,
    ctx.requests.filter((request) => request.op === 'services.add'),
  ]).toStrictEqual(['sleeping', []]);
});

test('it refuses a new imp whose address a service holds', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['httpd'] },
    port: 3000,
  });

  await expect(createReadyImp(ctx.client, { name: 'web--dev' })).rejects.toMatchObject({
    code: 'CONFLICT',
    message:
      'imp web--dev would share the address web--dev with service web of imp dev; choose another imp name',
  });
});

test('it refuses a move to a project whose name makes a service’s address too long', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'w'.repeat(40), argv: ['httpd'] },
    port: 3000,
  });

  await expect(
    ctx.client.imps.update({ name: 'dev', project: 'p'.repeat(30) }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.toInclude('give the service a name of 26 characters or fewer'),
  });
});

test('it refuses a port to an exec token as FORBIDDEN', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const token = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  const exec = ctx.buildClient(token.secret);

  await expect(
    exec.services.add({ name: 'dev', service: { name: 'web', argv: ['httpd'] }, port: 3000 }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const current = await ctx.client.services.list({ name: 'dev' });

  expect(current.services).toStrictEqual([]);
});

test('it keeps the old port when the agent refuses a replace that names another', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['httpd'] },
    port: 3000,
  });

  guest.failOp('services.add-checked', { code: 'BAD_REQUEST', message: 'argv is bad' });

  await expect(
    ctx.client.services.add({
      name: 'dev',
      service: { name: 'web', argv: ['httpd', '-v'] },
      port: 4000,
      replace: true,
    }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  const ports = await ctx.readPorts('dev');

  expect(ports.map((service) => service.port)).toStrictEqual([3000]);
});

test('it takes the address away with the service', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['httpd'] },
    port: 3000,
  });

  await ctx.client.services.remove({ name: 'dev', service: 'web' });

  const ports = await ctx.readPorts('dev');

  expect(ports).toStrictEqual([]);
});

test('it takes the address away of a service that the guest no longer has', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['httpd'] },
    port: 3000,
  });

  await ctx.dropGuestService(imp.id, 'web');

  const orphaned = await ctx.client.services.list({ name: 'dev' });

  await ctx.client.services.remove({ name: 'dev', service: 'web' });

  const ports = await ctx.readPorts('dev');

  expect([orphaned.addressesWithoutService, ports]).toStrictEqual([
    [{ name: 'web', port: 3000 }],
    [],
  ]);
});

test('it keeps the port of the add that won when two adds of one service race', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const [first, second] = await Promise.allSettled([
    ctx.client.services.add({
      name: 'dev',
      service: { name: 'web', argv: ['first'] },
      port: 3000,
    }),
    ctx.client.services.add({
      name: 'dev',
      service: { name: 'web', argv: ['second'] },
      port: 4000,
    }),
  ]);

  const ports = await ctx.readPorts('dev');
  const current = await ctx.client.services.list({ name: 'dev' });

  const added = [first.status, second.status, current.services[0]?.argv[0], ports[0]?.port];

  expect(added).toBeOneOf([
    ['fulfilled', 'rejected', 'first', 3000],
    ['rejected', 'fulfilled', 'second', 4000],
  ]);

  expect([first, second]).toContainEqual({
    status: 'rejected',
    reason: expect.objectContaining({
      code: 'CONFLICT',
      data: { kind: 'service', name: 'web' },
    }),
  });
});

test('it refuses a remove of a service named like an object’s own method as NOT_FOUND', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await expect(
    ctx.client.services.remove({ name: 'dev', service: 'constructor' }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test.each([
  {
    when: 'before an add is applied',
    oldArgv: null,
    applies: false,
    restarts: false,
    port: null,
    advertised: [],
    argv: null,
  },
  {
    when: 'after an add is applied',
    oldArgv: null,
    applies: true,
    restarts: false,
    port: 4000,
    advertised: ['web'],
    argv: 'second',
  },
  {
    when: 'before a replacement is applied',
    oldArgv: 'first',
    applies: false,
    restarts: false,
    port: 3000,
    advertised: ['web'],
    argv: 'first',
  },
  {
    when: 'after a replacement is applied',
    oldArgv: 'first',
    applies: true,
    restarts: false,
    port: 4000,
    advertised: ['web'],
    argv: 'second',
  },
  {
    when: 'before an add is applied and impd restarts',
    oldArgv: null,
    applies: false,
    restarts: true,
    port: null,
    advertised: [],
    argv: null,
  },
  {
    when: 'before a replacement is applied and impd restarts',
    oldArgv: 'first',
    applies: false,
    restarts: true,
    port: 3000,
    advertised: ['web'],
    argv: 'first',
  },
  {
    when: 'after an add is applied and impd restarts',
    oldArgv: null,
    applies: true,
    restarts: true,
    port: 4000,
    advertised: ['web'],
    argv: 'second',
  },
  {
    when: 'after a replacement is applied and impd restarts',
    oldArgv: 'first',
    applies: true,
    restarts: true,
    port: 4000,
    advertised: ['web'],
    argv: 'second',
  },
])('it reconciles a cut reply $when', async (trial) => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  let definition: NonNullable<AgentRequest['def']> | undefined;
  const interrupted = Promise.withResolvers<Socket>();
  const attempts: string[] = [];

  await startStubAgent(
    ctx.getVsockPath(imp.id),
    (socket, frame, frames) => {
      if (frames.length !== 1) {
        return;
      }

      const request = decodeMessageFrame(RequestSchema, frame);

      if (request.op === 'ping') {
        socket.end(
          encodeMessageFrame(FRAME_TYPES.response, PingSchema, { ok: true, version: '0.10.0' }),
        );
      } else if (request.op === 'services.prepare') {
        socket.end(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
      } else if (request.op === 'services.add-checked' && request.def !== undefined) {
        const applied = { ...request.def, addressAttempt: request.serviceAttempt };

        if (request.def.argv[0] === trial.oldArgv) {
          definition = applied;

          socket.end(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
        } else {
          attempts.push(request.op);

          if (trial.applies) {
            definition = applied;
          }

          if (trial.restarts) {
            interrupted.resolve(socket);
          } else {
            socket.end();
          }
        }
      } else if (request.op === 'services.list' || request.op === 'services.reconcile') {
        socket.end(
          encodeMessageFrame(FRAME_TYPES.response, ServicesListSchema, {
            services:
              definition === undefined ? [] : [{ name: 'web', state: 'running', def: definition }],
            imageUser: 'dev',
          }),
        );
      }
    },
    { stack: ctx.stack },
  );

  if (trial.oldArgv !== null) {
    await ctx.client.services.add({
      name: 'dev',
      service: { name: 'web', argv: [trial.oldArgv] },
      port: 3000,
    });
  }

  const adding = ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['second'] },
    port: 4000,
    replace: trial.oldArgv !== null,
  });

  const added = expect(adding).rejects.toThrow();

  if (!trial.restarts) {
    await added;
  }

  const socket = trial.restarts ? await interrupted.promise : null;

  if (socket !== null) {
    onTestFinished(() => {
      socket.destroy();
    });

    const provisional = await ctx.readPorts('dev');

    expect(provisional[0]?.port).toBe(4000);

    await ctx.restartImpd();

    await waitFor(() => expect(ctx.impd.imps.checkMovable(imp.id)).resolves.toBeNull());

    const startup = await ctx.readPorts('dev');

    expect(startup[0]?.port ?? null).toBe(trial.port);
  }

  const list = await ctx.client.services.list({ name: 'dev' });
  const ports = await ctx.readPorts('dev');
  const repeated = await ctx.client.services.list({ name: 'dev' });
  const advertised = await ctx.client.imps.url({ name: imp.id });

  if (socket !== null) {
    expect({
      adding: Bun.peek.status(adding),
      socket: socket.readyState,
    }).toStrictEqual({ adding: 'pending', socket: 'open' });

    socket.end();

    await added;
  }

  expect(attempts).toStrictEqual(['services.add-checked']);

  expect(advertised.addresses).toStrictEqual([
    { kind: 'local', url: imp.url, service: null },
    ...trial.advertised.map((service) => ({
      kind: 'local' as const,
      url: imp.url.replace('dev', `${service}--dev`),
      service,
    })),
  ]);

  expect([
    list.services[0]?.argv[0] ?? null,
    ports[0]?.port ?? null,
    list.services[0]?.isUnsettled,
    list.addressesWithoutService,
    repeated,
  ]).toStrictEqual([trial.argv, trial.port, undefined, undefined, list]);
});

test.each([
  { kind: 'vm.sleep', force: false },
  { kind: 'vm.forced-sleep', force: true },
])('it reads the one captured guest list after recovering a cut $kind commit', async (example) => {
  const killer = buildOperationKiller({
    moment: 'before-commit',
    stopAt: 1,
    step: { kind: example.kind, name: 'commitMemory', state: 'succeeded' },
  });

  const ctx = await setupTest({ wrapDatabase: killer.wrap });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'rowan' });

  await ctx.client.services.add({
    name: imp.name,
    service: { name: 'web', argv: ['httpd'], env: ['MODE=local-fixture'] },
  });

  const running = await ctx.client.services.list({ name: imp.name });

  ctx.requests.length = 0;

  const sleeping = ctx.client.imps.sleep({ name: imp.name, force: example.force });

  const first = await Promise.race([
    sleeping.then(() => 'slept'),
    killer.stopped.then(() => 'interrupted'),
  ]);

  invariant(first === 'interrupted', 'The sleep finished before impd reached the interruption.');

  const [sleep] = await readOperationsOfKind(ctx.db, example.kind);

  expect(sleep?.steps.find((step) => step.name === 'commitMemory')?.state).toBe('running');
  expect(ctx.fake.alive.size).toBe(0);

  await ctx.restartImpd();

  const recovered = await ctx.client.imps.get({ name: imp.name });
  const listed = await ctx.client.services.list({ name: imp.name });

  expect({
    state: recovered.state,
    listed,
    lists: ctx.requests.map((request) => request.op),
  }).toStrictEqual({
    state: 'sleeping',
    listed: running,
    lists: ['services.list'],
  });
});

test('it retries the guest list when an addressed add settles before the list is returned', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  const held = guest.holdNextAnswer('services.list');
  const listing = ctx.client.services.list({ name: imp.name });

  const reply = await held;

  try {
    await ctx.client.services.add({
      name: imp.name,
      service: { name: 'web', argv: ['httpd'] },
      port: 4000,
    });
  } finally {
    reply();
  }

  const listed = await listing;

  expect(listed).toMatchObject({
    recorded: true,
    services: [{ name: 'web', argv: ['httpd'] }],
  });

  expect(listed.addressesWithoutService).toBeUndefined();
});

test('it lists once after settling two addresses whose guest calls together take over 10 s', async () => {
  const ctx = await setupTest({ customAgent: true, frozenClockMs: 60_000 });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  guest.cutNextServiceChange('before');

  await expect(
    ctx.client.services.add({
      name: imp.name,
      service: { name: 'api', argv: ['api'] },
      port: 3000,
    }),
  ).rejects.toThrow();

  guest.cutNextServiceChange('after');

  await expect(
    ctx.client.services.add({
      name: imp.name,
      service: { name: 'web', argv: ['web'] },
      port: 4000,
    }),
  ).rejects.toThrow();

  const observedAtMs = ctx.now();
  const requests = guest.requests.length;
  const first = guest.holdNextAnswer('services.reconcile');
  const listing = ctx.client.services.list({ name: imp.name });

  ignoreRejection(listing, 'the list is observed after both guest replies');

  const replyFirst = await first;

  const second = guest.holdNextAnswer('services.reconcile');

  ctx.advance(6000);

  replyFirst();

  const replySecond = await second;

  ctx.advance(6000);

  replySecond();

  const listed = await listing;
  const ports = await ctx.readPorts(imp.name);

  expect({
    elapsedMs: ctx.now() - observedAtMs,
    operations: guest.requests.slice(requests).map((request) => request.op),
    recorded: listed.recorded,
    services: listed.services.map((service) => ({
      name: service.name,
      argv: service.argv,
      isUnsettled: service.isUnsettled,
    })),
    unmatched: listed.addressesWithoutService,
    ports,
  }).toStrictEqual({
    elapsedMs: 12_000,
    operations: ['services.reconcile', 'services.reconcile', 'services.list'],
    recorded: true,
    services: [{ name: 'web', argv: ['web'], isUnsettled: undefined }],
    unmatched: undefined,
    ports: [{ name: 'web', port: 4000 }],
  });

  await expect(ctx.impd.imps.checkMovable(imp.id)).resolves.toBeNull();
});

test('it retries a guest list across removal and recreation at the same port', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({
    name: imp.name,
    service: { name: 'web', argv: ['old'] },
    port: 4000,
  });

  const held = guest.holdNextAnswer('services.list');
  const listing = ctx.client.services.list({ name: imp.name });

  const reply = await held;

  try {
    await ctx.client.services.remove({ name: imp.name, service: 'web' });

    await ctx.client.services.add({
      name: imp.name,
      service: { name: 'web', argv: ['new'] },
      port: 4000,
    });
  } finally {
    reply();
  }

  const listed = await listing;

  expect(listed).toMatchObject({
    recorded: true,
    services: [{ name: 'web', argv: ['new'] }],
  });
});

test('it keeps a coherent orphan observation across a portless add', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({
    name: imp.name,
    service: { name: 'web', argv: ['httpd', '-p', '9090'] },
    port: 9090,
  });

  await ctx.dropGuestService(imp.id, 'web');

  const held = guest.holdNextAnswer('services.list');
  const listing = ctx.client.services.list({ name: imp.name });

  const reply = await held;

  try {
    await ctx.client.services.add({
      name: imp.name,
      service: { name: 'web', argv: ['httpd', '-p', '9090'] },
    });
  } finally {
    reply();
  }

  const observed = await listing;
  const current = await ctx.client.services.list({ name: imp.name });

  expect(observed).toStrictEqual({
    recorded: true,
    services: [],
    addressesWithoutService: [{ name: 'web', port: 9090 }],
  });

  expect(current.services).toMatchObject([{ name: 'web', argv: ['httpd', '-p', '9090'] }]);
  expect(current.addressesWithoutService).toBeUndefined();
});

test('it lists a published address without a service while reconciliation fails', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  guest.cutNextServiceChange('before');
  guest.failOp('services.reconcile', { code: 'INTERNAL', message: 'no definition' });

  await expect(
    ctx.client.services.add({
      name: imp.name,
      service: { name: 'web', argv: ['httpd'] },
      port: 4000,
    }),
  ).rejects.toThrow();

  await expect(createReadyImp(ctx.client, { name: 'web--dev' })).rejects.toMatchObject({
    code: 'CONFLICT',
    message: expect.stringContaining('with service web of imp dev'),
  });

  await expect(
    ctx.client.services.remove({ name: imp.name, service: 'web' }),
  ).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
  });

  const listed = await ctx.client.services.list({ name: imp.name });
  const ports = await ctx.readPorts(imp.name);

  expect({
    services: listed,
    advertised: ports,
  }).toStrictEqual({
    services: {
      recorded: true,
      services: [],
      addressesWithoutService: [{ name: 'web', port: 4000, isUnsettled: true }],
    },
    advertised: [{ name: 'web', port: 4000 }],
  });
});

test('it publishes on a running guest and removes the address after sleep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({
    name: imp.name,
    service: { name: 'web', argv: ['httpd'] },
    port: 3000,
  });

  const added = await ctx.readPorts(imp.name);

  await ctx.client.imps.sleep({ name: imp.name });
  await ctx.client.services.remove({ name: imp.name, service: 'web' });

  const removed = await ctx.readPorts(imp.name);

  expect([added, removed]).toStrictEqual([[{ name: 'web', port: 3000 }], []]);
});

test.each([
  { cut: 'before', command: 'first', port: 3000 },
  { cut: 'after', command: 'second', port: 4000 },
] as const)('it settles a replacement on list after a cut $cut application', async (example) => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['first'] },
    port: 3000,
  });

  guest.cutNextServiceChange(example.cut);

  await expect(
    ctx.client.services.add({
      name: 'dev',
      service: { name: 'web', argv: ['second'] },
      port: 4000,
      replace: true,
    }),
  ).rejects.toThrow();

  await expect(ctx.impd.imps.checkMovable(imp.id)).resolves.toMatchObject({ code: 'BUSY' });

  const listed = await ctx.client.services.list({ name: 'dev' });
  const ports = await ctx.readPorts('dev');

  expect({
    unsettled: listed.services[0]?.isUnsettled,
    command: listed.services[0]?.argv[0],
    ports: ports.map((service) => service.port),
    wakes: ctx.fake.wakes,
  }).toStrictEqual({
    unsettled: undefined,
    command: example.command,
    ports: [example.port],
    wakes: [],
  });

  await waitFor(() => expect(ctx.impd.imps.checkMovable(imp.id)).resolves.toBeNull());
});

test.each([
  { moment: 'before-commit', ports: [3000], unsettled: undefined },
  { moment: 'after-commit', ports: [3000], unsettled: undefined },
] as const)('it recovers a reservation cut $moment of its dispatch mark', async (example) => {
  const killer = buildOperationKiller({
    table: 'unsettled_addresses',
    moment: example.moment,
    stopAt: 5,
  });

  const ctx = await setupTest({ customAgent: true, wrapDatabase: killer.wrap });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['first'] },
    port: 3000,
  });

  const replacing = ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['second'] },
    port: 4000,
    replace: true,
  });

  ignoreRejection(replacing, 'the daemon exits before sending the mutation');

  await Promise.race([killer.stopped, replacing]);
  await ctx.restartImpd();

  await waitFor(() => expect(ctx.impd.imps.checkMovable(imp.id)).resolves.toBeNull());

  const ports = await ctx.readPorts('dev');
  const listed = await ctx.client.services.list({ name: 'dev' });

  expect({
    writes: killer.countWrites(),
    sent: guest.requests.map((request) => request.op).filter((op) => op.startsWith('services.')),
    ports: ports.map((entry) => entry.port),
    unsettled: listed.services[0]?.isUnsettled,
  }).toStrictEqual({
    writes: 5,
    sent: [
      'services.prepare',
      'services.add-checked',
      'services.prepare',
      ...(example.moment === 'after-commit' ? ['services.reconcile'] : []),
      'services.list',
    ],
    ports: [...example.ports],
    unsettled: example.unsettled,
  });
});

test.each([
  {
    cut: 'after its reservation commits',
    moment: 'after-commit',
    stopAt: 1,
    sent: 0,
    reconciles: 0,
    services: [],
    ports: [],
  },
  {
    cut: 'after its dispatch mark commits',
    moment: 'after-commit',
    stopAt: 2,
    sent: 0,
    reconciles: 1,
    services: [],
    ports: [],
  },
  {
    cut: 'after the guest added the service and before its settlement commits',
    moment: 'before-commit',
    stopAt: 3,
    sent: 1,
    reconciles: 1,
    services: ['web'],
    ports: [3000],
  },
  {
    cut: 'after its settlement commits',
    moment: 'after-commit',
    stopAt: 3,
    sent: 1,
    reconciles: 0,
    services: ['web'],
    ports: [3000],
  },
] as const)('it settles the address of an add killed $cut', async (row) => {
  const killer = buildOperationKiller({
    table: 'unsettled_addresses',
    moment: row.moment,
    stopAt: row.stopAt,
  });

  const ctx = await setupTest({ customAgent: true, wrapDatabase: killer.wrap });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  const adding = ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['httpd'] },
    port: 3000,
  });

  const first = await Promise.race([
    adding.then(() => 'added'),
    killer.stopped.then(() => 'interrupted'),
  ]);

  invariant(first === 'interrupted', 'The add finished before impd reached the interruption.');

  const reserved = await ctx.readPorts('dev');

  expect(reserved).toStrictEqual([{ name: 'web', port: 3000 }]);

  await ctx.restartImpd();

  await waitFor(() => expect(ctx.impd.imps.checkMovable(imp.id)).resolves.toBeNull());

  const ports = await ctx.readPorts('dev');
  const listed = await ctx.client.services.list({ name: 'dev' });

  expect({
    commits: killer.countWrites(),
    sent: guest.requests.filter((request) => request.op === 'services.add-checked').length,
    reconciles: guest.requests.filter((request) => request.op === 'services.reconcile').length,
    services: listed.services.map((service) => service.name),
    withoutService: listed.addressesWithoutService ?? [],
    ports: ports.map((entry) => entry.port),
  }).toStrictEqual({
    commits: row.stopAt,
    sent: row.sent,
    reconciles: row.reconciles,
    services: [...row.services],
    withoutService: [],
    ports: [...row.ports],
  });
});

test('it drops the address of an absent add after a failed observation', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  guest.cutNextServiceChange('before');

  await expect(
    ctx.client.services.add({
      name: 'dev',
      service: { name: 'web', argv: ['first'] },
      port: 3000,
    }),
  ).rejects.toThrow();

  const repairReconcile = guest.failOp('services.reconcile', {
    code: 'INTERNAL',
    message: 'no definition',
  });

  const duringFailure = await ctx.client.services.list({ name: 'dev' });

  expect(duringFailure).toStrictEqual({
    recorded: true,
    services: [],
    addressesWithoutService: [{ name: 'web', port: 3000, isUnsettled: true }],
  });

  await expect(ctx.impd.imps.checkMovable(imp.id)).resolves.toMatchObject({ code: 'BUSY' });

  repairReconcile();

  const listed = await ctx.client.services.list({ name: 'dev' });
  const ports = await ctx.readPorts('dev');

  await expect(ctx.impd.imps.checkMovable(imp.id)).resolves.toBeNull();

  expect({ listed, ports, wakes: ctx.fake.wakes }).toStrictEqual({
    listed: { recorded: true, services: [] },
    ports: [],
    wakes: [],
  });
});

test('it keeps the addressed service that the agent added before a warm wake', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  guest.cutNextServiceChange('after');

  await expect(
    ctx.client.services.add({
      name: 'dev',
      service: { name: 'web', argv: ['httpd'], env: ['MODE=fixture'] },
      port: 3000,
    }),
  ).rejects.toThrow();

  await ctx.client.imps.sleep({ name: 'dev' });

  await expect(ctx.impd.imps.checkMovable(imp.id)).resolves.toMatchObject({ code: 'BUSY' });

  await ctx.client.imps.wake({ name: 'dev' });

  await waitFor(async () => {
    ctx.advance(500);

    await expect(ctx.impd.imps.checkMovable(imp.id)).resolves.toBeNull();
  });

  const ports = await ctx.readPorts('dev');

  expect(ports.map((entry) => entry.port)).toStrictEqual([3000]);
});

test.each([
  { cut: 'before', ports: [3000] },
  { cut: 'after', ports: [] },
] as const)('it checks a removal cut $cut application on warm wake', async (example) => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['first'] },
    port: 3000,
  });

  guest.cutNextServiceChange(example.cut);

  await expect(ctx.client.services.remove({ name: 'dev', service: 'web' })).rejects.toThrow();

  await ctx.client.imps.sleep({ name: 'dev' });

  await expect(ctx.impd.imps.checkMovable(imp.id)).resolves.toMatchObject({ code: 'BUSY' });

  await ctx.client.imps.wake({ name: 'dev' });

  await waitFor(async () => {
    ctx.advance(500);

    await expect(ctx.impd.imps.checkMovable(imp.id)).resolves.toBeNull();
  });

  const ports = await ctx.readPorts('dev');

  expect(ports.map((entry) => entry.port)).toStrictEqual([...example.ports]);
});

test('it leaves the newer address in place when an older reconciliation arrives last', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['first'] },
    port: 3000,
  });

  guest.cutNextServiceChange('before');

  await expect(
    ctx.client.services.add({
      name: 'dev',
      service: { name: 'web', argv: ['second'] },
      port: 4000,
      replace: true,
    }),
  ).rejects.toThrow();

  const held = guest.holdNextAnswer('services.reconcile');
  const listing = ctx.client.services.list({ name: 'dev' });

  const release = await held;

  try {
    await ctx.client.services.add({
      name: 'dev',
      service: { name: 'web', argv: ['third'] },
      port: 5000,
      replace: true,
    });
  } finally {
    release();
  }

  await listing;

  const ports = await ctx.readPorts('dev');
  const current = await ctx.client.services.list({ name: 'dev' });

  expect({
    ports: ports.map((entry) => entry.port),
    command: current.services[0]?.argv[0],
  }).toStrictEqual({ ports: [5000], command: 'third' });
});

test('it lists all services and settles later rows when one guest reconciliation fails', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  for (const [name, port] of [
    ['api', 3000],
    ['web', 3100],
  ] as const) {
    await ctx.client.services.add({ name: 'dev', service: { name, argv: ['first'] }, port });

    guest.cutNextServiceChange('after');

    await expect(
      ctx.client.services.add({
        name: 'dev',
        service: { name, argv: ['second'] },
        port: port + 1000,
        replace: true,
      }),
    ).rejects.toThrow();
  }

  guest.failOp('services.reconcile', { code: 'INTERNAL', message: 'no definition' }, 'api');

  const list = await ctx.client.services.list({ name: 'dev' });

  expect(list.services.map((service) => [service.name, service.isUnsettled])).toStrictEqual([
    ['api', true],
    ['web', undefined],
  ]);
});

test('it opens the API while startup reconciliation waits and blocks moves until settlement', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  for (const [name, port] of [
    ['api', 3000],
    ['web', 4000],
  ] as const) {
    guest.cutNextServiceChange('after');

    await expect(
      ctx.client.services.add({
        name: imp.name,
        service: { name, argv: ['fixture'] },
        port,
      }),
    ).rejects.toThrow();
  }

  const held = guest.holdNextAnswer('services.reconcile');
  const restarting = ctx.restartImpd();

  const release = await held;

  try {
    await waitFor(() => restarting, { timeoutMs: 1000 });

    const running = await ctx.client.imps.get({ name: imp.name });

    expect(running.state).toBe('running');

    await expect(ctx.impd.imps.checkMovable(imp.id)).resolves.toMatchObject({ code: 'BUSY' });
  } finally {
    release();

    await restarting;
  }

  await waitFor(() => expect(ctx.impd.imps.checkMovable(imp.id)).resolves.toBeNull());
});

test('#services.restart lets a manage token limited to some imps restart a service that runs as root on an imp it reaches', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev-a' });

  await ctx.client.services.add({
    name: 'dev-a',
    service: { name: 'db', argv: ['postgres'], user: 'root' },
  });

  const token = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });
  const before = await ctx.client.services.list({ name: 'dev-a' });

  await ctx.buildClient(token.secret).services.restart({ name: 'dev-a', service: 'db' });

  const after = await ctx.client.services.list({ name: 'dev-a' });

  expect([before.services[0]?.pid, after.services[0]?.pid]).toStrictEqual([101, 102]);
});

test('#services.restart answers NOT_FOUND to a manage token limited to some imps on an imp it does not reach', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'prod-a' });

  await ctx.client.services.add({
    name: 'prod-a',
    service: { name: 'db', argv: ['postgres'], user: 'root' },
  });

  const token = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const restarting = ctx
    .buildClient(token.secret)
    .services.restart({ name: 'prod-a', service: 'db' });

  await expect(restarting).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test.each([
  {
    call: 'add',
    run: (client: Pick<ImpClient, 'services'>): Promise<unknown> =>
      client.services.add({ name: 'dev', service: { name: 'web', argv: ['serve'], user: 'app' } }),
  },
  {
    call: 'remove',
    run: (client: Pick<ImpClient, 'services'>): Promise<unknown> =>
      client.services.remove({ name: 'dev', service: 'db' }),
  },
  {
    call: 'restart',
    run: (client: Pick<ImpClient, 'services'>): Promise<unknown> =>
      client.services.restart({ name: 'dev', service: 'db' }),
  },
])('it refuses a $call whose token was removed while it waited for the imp', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'db', argv: ['postgres'], user: 'app' },
  });

  const token = await ctx.client.tokens.create({ name: 'worker', scope: 'exec' });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.requests.length = 0;

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.imps.withImpId(imp.id, () => held.promise);
  const outcome = toSettledResult(row.run(ctx.buildClient(token.secret)));

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
  });

  await ctx.client.tokens.remove({ name: 'worker' });

  held.resolve();

  await holding;

  const settled = await outcome;

  expect({ settled, requests: ctx.requests, wakes: ctx.fake.wakes }).toMatchObject({
    settled: { status: 'rejected', reason: { code: 'UNAUTHORIZED' } },
    requests: [],
    wakes: [],
  });
});

test.each(
  [
    {
      call: 'add',
      run: (client: Pick<ImpClient, 'services'>): Promise<unknown> =>
        client.services.add({
          name: 'dev',
          service: { name: 'web', argv: ['serve'], user: 'app' },
        }),
    },
    {
      call: 'remove',
      run: (client: Pick<ImpClient, 'services'>): Promise<unknown> =>
        client.services.remove({ name: 'dev', service: 'db' }),
    },
    {
      call: 'restart',
      run: (client: Pick<ImpClient, 'services'>): Promise<unknown> =>
        client.services.restart({ name: 'dev', service: 'db' }),
    },
  ].flatMap((each) => [
    { ...each, rights: 'exec grant', reads: 'web', code: 'FORBIDDEN' },
    { ...each, rights: 'sight', reads: 'none', code: 'NOT_FOUND' },
  ]),
)(
  'it answers $code to a $call when the imp leaves the token’s $rights while the call waits for it',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    const imp = await createReadyImp(ctx.client, {
      name: 'dev',
      labels: { team: 'web', site: 'web' },
    });

    await ctx.client.services.add({
      name: 'dev',
      service: { name: 'db', argv: ['postgres'], user: 'app' },
    });

    const token = await ctx.client.tokens.create({
      name: 'worker',
      grants: [
        { scope: 'exec', on: { labels: { team: 'web' } } },
        { scope: 'read', on: { labels: { site: row.reads } } },
      ],
    });

    await ctx.client.imps.sleep({ name: 'dev' });

    ctx.requests.length = 0;

    const held = Promise.withResolvers<void>();

    onTestFinished(() => {
      held.resolve();
    });

    const holding = ctx.imps.withImpId(imp.id, () => held.promise);

    // ahead of the call in the queue, so the labels change while the call waits
    const relabelling = ctx.client.imps.update({ name: 'dev', labels: { site: 'web' } });

    await waitFor(() => {
      expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
    });

    const outcome = toSettledResult(row.run(ctx.buildClient(token.secret)));

    await waitFor(() => {
      expect(ctx.imps.countTurnQueue(imp.id)).toBe(3);
    });

    held.resolve();

    await holding;
    await relabelling;

    const settled = await outcome;

    expect({ settled, requests: ctx.requests, wakes: ctx.fake.wakes }).toMatchObject({
      settled: { status: 'rejected', reason: { code: row.code } },
      requests: [],
      wakes: [],
    });
  },
);

test.each(
  [
    {
      call: 'add',
      run: (client: Pick<ImpClient, 'services'>): Promise<unknown> =>
        client.services.add({
          name: 'dev',
          service: { name: 'web', argv: ['serve'], user: 'app' },
        }),
    },
    {
      call: 'remove',
      run: (client: Pick<ImpClient, 'services'>): Promise<unknown> =>
        client.services.remove({ name: 'dev', service: 'db' }),
    },
    {
      call: 'restart',
      run: (client: Pick<ImpClient, 'services'>): Promise<unknown> =>
        client.services.restart({ name: 'dev', service: 'db' }),
    },
  ].flatMap((each) => [
    {
      ...each,
      loss: 'token is removed',
      code: 'UNAUTHORIZED',
      lose: (ctx: Awaited<ReturnType<typeof setupTest>>): Promise<unknown> =>
        ctx.client.tokens.remove({ name: 'worker' }),
    },
    {
      ...each,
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
  ]),
)('it answers $code to a $call and sends nothing when its $loss during the wake', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, {
    name: 'dev',
    labels: { team: 'web', site: 'web' },
  });

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'db', argv: ['postgres'], user: 'app' },
  });

  const token = await ctx.client.tokens.create({
    name: 'worker',
    grants: [
      { scope: 'exec', on: { labels: { team: 'web' } } },
      { scope: 'read', on: { labels: { site: 'web' } } },
    ],
  });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.requests.length = 0;

  const wake = ctx.fake.hold('wake');

  onTestFinished(wake.release);

  const outcome = toSettledResult(row.run(ctx.buildClient(token.secret)));

  await wake.reached;

  await row.lose(ctx, imp.id);

  wake.release();

  const settled = await outcome;

  expect({
    settled,
    requests: ctx.requests,
    wakes: ctx.fake.wakes.length,
    uses: ctx.imps.tracker.count(imp.id, 'exec'),
  }).toMatchObject({
    settled: { status: 'rejected', reason: { code: row.code } },
    requests: [],
    wakes: 1,
    uses: 0,
  });
});

test('#services.list reaches an imp in a project by its project and name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'pr-142', project: 'shop' });

  const listed = await ctx.client.services.list({ name: 'shop/pr-142' });

  expect(listed).toStrictEqual({ recorded: true, services: [] });
});

test('it refuses to publish a service under the API label', async () => {
  const ctx = await setupTest({
    env: {
      IMP_DOMAIN: 'imp.test',
      IMP_API_HOST: 'api--web.imp.test',
      IMP_DNS_PROVIDER: 'challtestsrv',
      IMP_DNS_API_URL: 'http://127.0.0.1:1',
      IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
      IMP_E2E: '1',
    },
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'web' });

  await expect(
    ctx.client.services.add({
      name: 'web',
      service: { name: 'api', argv: ['synthetic-command'] },
      port: 8080,
    }),
  ).rejects.toMatchObject({
    code: 'NAME_RESERVED',
  });
});

test('it finishes an addressed add that wakes an imp and preserves its address on a duplicate', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['httpd'] },
    port: 3000,
  });

  const first = await ctx.client.services.list({ name: 'dev' });

  await ctx.restartImpd();

  await expect(
    ctx.client.services.add({
      name: 'dev',
      service: { name: 'web', argv: ['httpd'] },
      port: 4000,
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });

  const second = await ctx.client.services.list({ name: 'dev' });
  const ports = await ctx.readPorts('dev');

  expect([second, ports[0]?.port]).toStrictEqual([first, 3000]);
});

test('it retains a sleeping imp’s recorded list after impd restarts', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['httpd'], env: ['PASSWORD=snapshot-value'] },
  });

  const running = await ctx.client.services.list({ name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.restartImpd();

  const listed = await ctx.client.services.list({ name: 'dev' });
  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect([listed, imp.state]).toStrictEqual([running, 'sleeping']);
});

test('it settles a cut add when the imp wakes, before another list', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  guest.cutNextServiceChange('before');

  await expect(
    ctx.client.services.add({
      name: 'dev',
      service: { name: 'web', argv: ['httpd'] },
      port: 4000,
    }),
  ).rejects.toThrow();

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  await waitFor(async () => {
    ctx.advance(500);

    const ports = await ctx.readPorts('dev');

    expect(ports).toStrictEqual([]);
  });
});

test('it restores the settled port after a cut duplicate with the same definition', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  const service = { name: 'web', argv: ['httpd'] };

  await ctx.client.services.add({ name: 'dev', service, port: 3000 });

  guest.cutNextServiceChange('before');

  await expect(ctx.client.services.add({ name: 'dev', service, port: 4000 })).rejects.toThrow();

  await ctx.client.services.list({ name: 'dev' });

  const ports = await ctx.readPorts('dev');

  expect(ports[0]?.port).toBe(3000);
});

test('it settles a cut replacement before trying to take another port for the same service', async () => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['httpd'] },
    port: 3000,
  });

  guest.cutNextServiceChange('before');

  await expect(
    ctx.client.services.add({
      name: 'dev',
      service: { name: 'web', argv: ['second'] },
      port: 4000,
      replace: true,
    }),
  ).rejects.toThrow();

  await expect(
    ctx.client.services.add({
      name: 'dev',
      service: { name: 'web', argv: ['third'] },
      port: 5000,
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });

  const ports = await ctx.readPorts('dev');

  expect(ports[0]?.port).toBe(3000);
});

test.each([
  { cut: 'before', present: true, port: 3000 },
  { cut: 'after', present: false, port: null },
] as const)('it settles a removal cut $cut the guest changes the service', async (trial) => {
  const ctx = await setupTest({ customAgent: true });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.10.0';

  const imp = await createReadyImp(ctx.client, { name: 'dev' });
  const guest = await ctx.startOwnGuest(imp.id);

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['httpd'] },
    port: 3000,
  });

  guest.cutNextServiceChange(trial.cut);

  await expect(ctx.client.services.remove({ name: 'dev', service: 'web' })).rejects.toThrow();

  const listed = await ctx.client.services.list({ name: 'dev' });
  const ports = await ctx.readPorts('dev');

  expect([listed.services.length > 0, ports[0]?.port ?? null]).toStrictEqual([
    trial.present,
    trial.port,
  ]);
});
