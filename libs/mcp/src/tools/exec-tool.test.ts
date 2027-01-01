import { expect, onTestFinished, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import { readImpByName, startStubImpdRelease, updateImpMove } from '@impz/daemon/test-utils';
import { seedOperation } from '@impz/daemon/test-utils/platform/seed-operation';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { awaitWhileAdvancing } from '@impz/shared/test-utils/await-while-advancing';
import type { TestExec } from '@impz/testing';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createStubShell } from '@impz/testing/stand-in/vm/create-stub-shell';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { buildImpGuard } from '../imp-guard';
import { buildStubAfter } from '../test-utils/build-stub-after';
import { buildStubRepeat } from '../test-utils/build-stub-repeat';
import { createMcpServer } from '../test-utils/create-mcp-server';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const requests: TestExec[] = [];
  const signals: string[] = [];

  const harness = await startTestImpd(stack, {
    rootToken: 'root-token',
    env: { IMP_SUBNET: '127.0.0.0/16' },
    guest: {
      exec: async (run) => {
        requests.push(run);

        const command = run.argv[0] === '/bin/sh' ? run.argv[2] : run.argv.join(' ');

        invariant(command !== undefined && command !== '');

        const [program, arg] = command.split(' ');

        if (program === 'echo') {
          run.stdout.write(`${command.slice(5)}\n`);

          return { code: 0 };
        }

        if (program === 'cat') {
          for await (const chunk of run.stdin) {
            run.stdout.write(chunk);
          }

          return { code: 0 };
        }

        if (program === 'fail') {
          run.stdout.write('partial');
          run.stderr.write('boom');

          return { code: 3 };
        }

        if (program === 'flood') {
          const body = new Uint8Array(Number(arg)).fill(120);

          body.set(new TextEncoder().encode('HEAD'));
          body.set(new TextEncoder().encode('TAIL'), body.length - 4);
          run.stdout.write(body);

          return { code: 0 };
        }

        invariant(program === 'sleepy' || program === 'stubborn' || program === 'waiting');

        if (program === 'waiting') {
          run.stdout.write('private result');
        }

        const exit = Promise.withResolvers<{ code: number; signal: number }>();

        run.onSignal((signal) => {
          signals.push(`${command}:${String(signal)}`);

          if (program !== 'stubborn' || signal !== 15) {
            exit.resolve({ code: 0, signal });
          }
        });

        run.closed.addEventListener('abort', () => {
          exit.resolve({ code: 0, signal: 0 });
        });

        return exit.promise;
      },
    },
  });

  const db = harness.db;
  const dataDir = harness.dataDir;
  const url = harness.url;
  const repeat = buildStubRepeat();
  const after = buildStubAfter();

  const mcp = createMcpServer({
    version: '1.2.3',
    clock: harness.clock,
    killGraceMs: 50,
    progressIntervalMs: 1000,
    repeat: repeat.repeat,
    after: after.after,
  });

  stack.defer(() => mcp.close());

  const rootClient = createImpClient({ url, token: 'root-token' });
  const sent: unknown[] = [];

  const call = async (
    name: string,
    args: Readonly<Record<string, unknown>>,
    key = 'first',
    client = rootClient,
  ) => {
    let response = '';

    await mcp.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
      {
        reply: (message) => {
          response = message;
        },
        client,
        guard: buildImpGuard({ all: true }),
        scope: 'exec',
        key,
      },
    );

    return response;
  };

  const startCommand = async (imp: string, command: string, client = rootClient) => {
    const started = await call('imp_exec', { imp, command, waitSeconds: 0 }, 'first', client);

    const id = /Command (?<id>[a-f0-9-]+) is still running/u.exec(started)?.groups?.['id'];

    invariant(id !== undefined);

    await waitFor(() => {
      expect(requests).toHaveLength(1);
    });

    return id;
  };

  const sendToImpd = (request: Request) => harness.impd.api.app.handle(request);

  const buildReleaseClient = (releaseURL: string) =>
    createImpClient({
      url: releaseURL,
      token: 'root-token',
      connect: (socketURL) => {
        const target = new URL(socketURL);

        target.host = new URL(url).host;

        return new WebSocket(target);
      },
    });

  return {
    sendToImpd,
    buildReleaseClient,
    startCommand,
    guest: { requests, signals },
    operations: harness.impd.governed.operations,
    brokerPort: harness.config.brokerPort,
    installs: harness.bundleInstalls,
    clock: harness.clock,
    advance: harness.advance,
    createTestImage: harness.createTestImage,
    db,
    dataDir,
    stack,
    url,
    rootClient,
    call,
    mcp,
    repeat,
    after,
    sent,
    reply: (message: string) => {
      sent.push(JSON.parse(message));
    },
  };
}

test('it runs a command line through /bin/sh -c and returns its output', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = ctx.guest;

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'imp_exec',
        arguments: { imp: 'dev', command: 'echo hi', cwd: '/srv', env: { GREETING: 'hi' } },
      },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: '<output>hi\n</output>' }],
        isError: false,
      },
    },
  ]);

  expect(guest.requests).toMatchObject([{ argv: ['/bin/sh', '-c', 'echo hi'], cwd: '/srv' }]);
  expect(guest.requests[0]?.env).toStrictEqual({ GREETING: 'hi' });
});

test('it runs argv as it is, with stdin', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = ctx.guest;

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_exec', arguments: { imp: 'dev', argv: ['cat'], stdin: 'piped' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: '<output>piped</output>' }],
        isError: false,
      },
    },
  ]);

  expect(guest.requests).toMatchObject([{ argv: ['cat'] }]);
});

test('it answers a non-zero exit as a result, not a tool error', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_exec', arguments: { imp: 'dev', argv: ['fail'] } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: '<output>partialboom</output>\nExited with code 3.' }],
        isError: false,
      },
    },
  ]);
});

test("it passes a requirement to impd, whose refusal comes back as the tool's error", async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = ctx.guest;

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_exec', arguments: { imp: 'dev', argv: ['ls'], require: ['broker'] } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: 'BROKER_NOT_READY: the imp has no grant, so the broker has nothing for it; grant it a secret first',
          },
        ],
        isError: true,
      },
    },
  ]);

  expect(guest.requests).toStrictEqual([]);
});

test('it reports the missing Commands procedure without starting a guest command', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const client = createImpClient({
    url: ctx.url,
    token: 'root-token',
    fetch: (request) =>
      new URL(request.url).pathname === '/rpc/exec/ticket'
        ? Promise.resolve(new Response('Not Found', { status: 404 }))
        : fetch(request),
  });

  const reply = await ctx.call('imp_exec', { imp: 'dev', argv: ['true'] }, 'first', client);

  expect(JSON.parse(reply)).toStrictEqual({
    jsonrpc: '2.0',
    id: 1,
    result: {
      content: [{ type: 'text', text: 'impd has no procedure exec.ticket' }],
      isError: true,
    },
  });

  expect(ctx.guest.requests).toStrictEqual([]);
});

test('it gives the guest the proxy and CA for an exec that wakes an imp with a broker grant', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = ctx.guest;

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.rootClient.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-1' });
  await ctx.rootClient.grants.add({ name: 'dev', secret: 'gh' });
  await ctx.rootClient.imps.sleep({ name: 'dev', waitSeconds: 25 });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'imp_exec',
        arguments: { imp: 'dev', argv: ['echo', 'hi'], require: ['broker'] },
      },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: '<output>hi\n</output>' }],
        isError: false,
      },
    },
  ]);

  expect(ctx.installs).not.toBeEmpty();

  expect(guest.requests).toMatchObject([
    {
      argv: ['echo', 'hi'],
      env: {
        HTTPS_PROXY: `http://127.0.0.1:${String(ctx.brokerPort)}`,
        https_proxy: `http://127.0.0.1:${String(ctx.brokerPort)}`,
        CURL_CA_BUNDLE: '/etc/imp/broker-ca.pem',
        SSL_CERT_FILE: '/etc/imp/broker-ca.pem',
      },
    },
  ]);
});

test('it refuses an unknown requirement before anything runs', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = ctx.guest;

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_exec', arguments: { imp: 'dev', argv: ['ls'], require: ['net'] } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: 'Input validation error: Invalid arguments for tool imp_exec: require.0: Invalid input: expected "broker"',
          },
        ],
        isError: true,
      },
    },
  ]);

  expect(guest.requests).toStrictEqual([]);
});

test('it refuses a call with neither command nor argv', async () => {
  const ctx = await setupTest();

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_exec', arguments: { imp: 'dev' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: expect.stringContaining('give either command or argv'),
          },
        ],
        isError: true,
      },
    },
  ]);
});

test('it refuses a call with both command and argv', async () => {
  const ctx = await setupTest();

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_exec', arguments: { imp: 'dev', command: 'x', argv: ['x'] } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: expect.stringContaining('give either command or argv'),
          },
        ],
        isError: true,
      },
    },
  ]);
});

test('it refuses an outer exec in the agent, and nothing runs', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = ctx.guest;

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_exec', arguments: { imp: 'dev', argv: ['ls'], outer: true } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: 'Input validation error: Invalid arguments for tool imp_exec: Unrecognized key: "outer"',
          },
        ],
        isError: true,
      },
    },
  ]);

  expect(guest.requests).toStrictEqual([]);
});

test('it keeps the head and the tail of a large output and counts what it dropped', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'imp_exec',
        arguments: { imp: 'dev', command: 'flood 1000000', maxOutputBytes: 16_384 },
      },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const stdout = [
    `HEAD${'x'.repeat(8192 - 4)}`,
    `</output>\n[... ${String(1_000_000 - 16_384)} bytes dropped ...]\n<output>`,
    `${'x'.repeat(8192 - 4)}TAIL`,
  ].join('');

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.stringContaining(stdout) }],
        isError: false,
      },
    },
  ]);
});

test('it sends SIGTERM to a command at its timeout and reports timedOut', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = ctx.guest;

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const mcp = createMcpServer({ version: '1.2.3', clock: ctx.clock, killGraceMs: 50 });

  ctx.stack.defer(() => mcp.close());

  const call = mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'imp_exec',
        arguments: { imp: 'dev', command: 'sleepy', timeoutSeconds: 1 },
      },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  await awaitWhileAdvancing(call, () => {
    ctx.advance(250);
  });

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: 'Timed out (SIGTERM).' }],
        isError: false,
      },
    },
  ]);

  expect(guest.signals).toStrictEqual(['sleepy:15']);

  // The guest agent kills what is left of the group itself, so no second exec
  // opens.
  expect(guest.requests).toMatchObject([{ argv: ['/bin/sh', '-c', 'sleepy'], killGraceMs: 50 }]);
});

// On a guest agent before protocol 0.8.0, the rest of the group outlives the
// stop until the imp restarts.
test('it opens no second exec to stop a command on an agent from before the group kill', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = createStubShell();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  await startTestGuest(buildTestVmPaths(ctx.dataDir, record.id).vsockSocket, {
    exec: guest.exec,
    lacksKillGrace: true,
    stack: ctx.stack,
  });

  const call = ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'imp_exec',
        arguments: { imp: 'dev', command: 'sleepy', timeoutSeconds: 1, env: { GREETING: 'hi' } },
      },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  await waitFor(() => {
    expect(guest.requests).toHaveLength(1);
  });

  ctx.after.fire(1000);

  await call;

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: 'Timed out (SIGTERM).' }],
        isError: false,
      },
    },
  ]);

  expect(guest.requests).toMatchObject([
    { argv: ['/bin/sh', '-c', 'sleepy'], env: { GREETING: 'hi' } },
  ]);
});

test('it sends SIGKILL after the grace to a command that ignores SIGTERM', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = ctx.guest;

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const call = ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'imp_exec',
        arguments: { imp: 'dev', command: 'stubborn', timeoutSeconds: 1 },
      },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  await waitFor(() => {
    expect(guest.requests).toHaveLength(1);
  });

  ctx.after.fire(1000);

  await waitFor(() => {
    expect(guest.signals).toContain('stubborn:15');
    expect(ctx.after.countPending(50)).toBe(1);
  });

  ctx.after.fire(50);

  await call;

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: 'Timed out (SIGKILL).' }],
        isError: false,
      },
    },
  ]);

  expect(guest.signals).toStrictEqual(['stubborn:15', 'stubborn:9']);
  expect(guest.requests).toMatchObject([{ argv: ['/bin/sh', '-c', 'stubborn'] }]);
});

test('it stops a cancelled exec and sends no response', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = ctx.guest;

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const context = {
    reply: ctx.reply,
    client: createImpClient({ url: ctx.url, token: 'root-token' }),
    guard: buildImpGuard({ all: true }),
    scope: 'manage' as const,
  };

  const call = ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'imp_exec', arguments: { imp: 'dev', command: 'stubborn' } },
    }),
    context,
  );

  await waitFor(() => {
    invariant(guest.requests[0]);
  });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 7, reason: 'user' },
    }),
    context,
  );

  await waitFor(() => {
    expect(guest.signals).toContain('stubborn:15');
    expect(ctx.after.countPending(50)).toBe(1);
  });

  ctx.after.fire(50);

  await call;

  expect(ctx.sent).toStrictEqual([]);
  expect(guest.signals).toStrictEqual(['stubborn:15', 'stubborn:9']);
});

test('it never starts an exec whose cancel arrives while its arguments are checked', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = ctx.guest;

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const context = {
    reply: ctx.reply,
    client: createImpClient({ url: ctx.url, token: 'root-token' }),
    guard: buildImpGuard({ all: true }),
    scope: 'manage' as const,
  };

  await ctx.mcp.receive('{"jsonrpc":"2.0","id":0,"method":"ping"}', {
    ...context,
    reply: () => {},
  });

  const call = ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'imp_exec', arguments: { imp: 'dev', command: 'echo hi' } },
    }),
    context,
  );

  const cancelled = ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 7, reason: 'user' },
    }),
    context,
  );

  await Promise.all([call, cancelled]);

  expect(ctx.sent).toStrictEqual([]);
  expect(guest.requests).toStrictEqual([]);
});

test('it stops every call in flight on close, as when the client goes away', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = ctx.guest;

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const call = ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_exec', arguments: { imp: 'dev', command: 'sleepy' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  await waitFor(() => {
    invariant(guest.requests[0]);
  });

  await ctx.mcp.close();

  await call;

  expect(ctx.sent).toStrictEqual([]);
  expect(guest.signals).toStrictEqual(['sleepy:15']);
});

test('it sends a progress notification on each tick while a call with a progress token runs', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = ctx.guest;

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const context = {
    reply: ctx.reply,
    client: createImpClient({ url: ctx.url, token: 'root-token' }),
    guard: buildImpGuard({ all: true }),
    scope: 'manage' as const,
  };

  const call = ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'imp_exec',
        arguments: { imp: 'dev', command: 'sleepy' },
        _meta: { progressToken: 'p1' },
      },
    }),
    context,
  );

  await waitFor(() => {
    invariant(guest.requests[0]);
  });

  ctx.repeat.tick(1000);
  ctx.repeat.tick(1000);

  await ctx.mcp.receive(
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }),
    context,
  );

  await call;

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: {
        progressToken: 'p1',
        progress: 1,
        message: expect.stringMatching(/^still running after \d+ s$/u),
      },
    },
    {
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: {
        progressToken: 'p1',
        progress: 2,
        message: expect.stringMatching(/^still running after \d+ s$/u),
      },
    },
  ]);
});

test('it boots a stopped imp for an exec', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.rootClient.imps.stop({ name: 'dev', waitSeconds: 25 });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_exec', arguments: { imp: 'dev', command: 'echo up' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: '<output>up\n</output>' }],
        isError: false,
      },
    },
  ]);
});

test('it leaves a stopped imp running after an exec', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.rootClient.imps.stop({ name: 'dev', waitSeconds: 25 });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_exec', arguments: { imp: 'dev', command: 'echo up' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({ url: ctx.url, token: 'root-token' }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const imp = await ctx.rootClient.imps.get({ name: 'dev' });

  expect(imp.state).toBe('running');
});

test('it continues and stops a running command only for the owner and expires its output', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = ctx.guest;

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const limited = await ctx.rootClient.tokens.create({
    name: 'limited',
    scope: 'exec',
    imps: ['other-*'],
  });

  const restricted = createImpClient({ url: ctx.url, token: limited.secret });
  const call = ctx.call;

  const started = await call('imp_exec', { imp: 'dev', command: 'sleepy', waitSeconds: 0 });

  const command = /Command (?<id>[a-f0-9-]+) is still running/u.exec(started)?.groups?.['id'];

  invariant(command !== undefined);

  await waitFor(() => {
    expect(guest.requests).toHaveLength(1);
  });

  const denied = await call('imp_stop', { command }, 'second');

  expect(denied).toContain('COMMAND_LOST: impd has no such command.');

  const hidden = await call('imp_output', { command, waitSeconds: 0 }, 'first', restricted);

  expect(hidden).toContain('NOT_FOUND');

  const refused = await call('imp_stop', { command }, 'first', restricted);

  expect(refused).toContain('NOT_FOUND');

  const reader = await ctx.rootClient.tokens.create({
    name: 'observer',
    scope: 'read',
    imps: ['dev'],
  });

  const readOnly = createImpClient({ url: ctx.url, token: reader.secret });

  const noOutput = await call('imp_output', { command, waitSeconds: 0 }, 'first', readOnly);
  const noStop = await call('imp_stop', { command }, 'first', readOnly);

  expect([noOutput, noStop]).toStrictEqual([
    expect.stringContaining('FORBIDDEN'),
    expect.stringContaining('FORBIDDEN'),
  ]);

  const running = await call('imp_output', { command, waitSeconds: 0 });

  expect(running).toContain('still running');

  const stopped = await call('imp_stop', { command });

  expect(stopped).toContain('Stopped.');
  expect(guest.signals).toContain('sleepy:15');

  ctx.after.fire(600_000);

  const expired = await call('imp_output', { command });

  expect(expired).toBe(denied);

  const large = await call('imp_exec', { imp: 'dev', command: 'flood 10000' });

  const id = /imp_output command ."(?<id>[a-f0-9-]+)/u.exec(large)?.groups?.['id'];

  invariant(id !== undefined);

  expect(large.length).toBeLessThan(4500);

  const replay = await call('imp_output', { command: id, offset: 2048 });

  expect(replay).toContain('offset 6144');
  expect(guest.requests).toHaveLength(2);

  const release = startStubImpdRelease(ctx.stack, ctx.sendToImpd, {
    withoutFields: { 'exec/ticket': ['impId'] },
  });

  const legacy = ctx.buildReleaseClient(release.url);

  const previous = await call('imp_exec', { imp: 'dev', command: 'flood 10000' }, 'first', legacy);

  expect(previous).toContain('Cannot confirm the original imp ID');
  expect(previous).not.toContain('HEAD');

  const unbound = await call(
    'imp_exec',
    { imp: 'dev', command: 'sleepy', waitSeconds: 0 },
    'first',
    legacy,
  );

  const reference = /Command (?<id>[a-f0-9-]+) is still running/u.exec(unbound)?.groups?.['id'];

  invariant(reference !== undefined);

  const unboundOutput = await call('imp_output', { command: reference, waitSeconds: 0 });
  const unboundStop = await call('imp_stop', { command: reference });

  expect([unboundOutput, unboundStop]).toStrictEqual([
    expect.stringContaining('Cannot confirm the original imp ID'),
    expect.stringContaining('Cannot confirm the original imp ID'),
  ]);
});

test.each([
  ['imp_output', 'still running', []],
  ['imp_stop', 'Stopped.', ['sleepy:15']],
] as const)('it allows %s on a visible claimed imp', async (tool, expected, signals) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.rootClient, { name: 'oak' });
  const command = await ctx.startCommand('oak', 'sleepy');

  await updateImpMove(ctx.db, imp.id, 'sending');

  const answer = await ctx.call(tool, {
    command,
    ...(tool === 'imp_output' && { waitSeconds: 0 }),
  });

  expect([answer, ctx.guest.signals]).toStrictEqual([
    expect.stringContaining(expected),
    [...signals],
  ]);
});

test('it hides output and refuses cancellation after a claim hides the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.rootClient, { name: 'oak' });
  const command = await ctx.startCommand('oak', 'sleepy');

  await updateImpMove(ctx.db, imp.id, 'sending');
  await updateImpMove(ctx.db, imp.id, 'moved');

  const output = await ctx.call('imp_output', { command, waitSeconds: 0 });
  const stopped = await ctx.call('imp_stop', { command });

  expect([output, stopped, ctx.guest.signals]).toStrictEqual([
    expect.stringContaining('NOT_FOUND'),
    expect.stringContaining('NOT_FOUND'),
    [],
  ]);
});

test('it refuses output if the caller loses access during the wait', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'oak' });

  const token = await ctx.rootClient.tokens.create({
    name: 'observer',
    scope: 'exec',
    imps: ['oak'],
  });

  const client = createImpClient({ url: ctx.url, token: token.secret });

  const command = await ctx.startCommand('oak', 'sleepy', client);

  const waiting = ctx.call('imp_output', { command, waitSeconds: 4 }, 'first', client);

  await waitFor(() => {
    expect(ctx.after.countPending(4000)).toBe(1);
  });

  await ctx.rootClient.tokens.remove({ name: 'observer' });

  ctx.after.fire(4000);

  await expect(waiting).resolves.toContain('UNAUTHORIZED');
});

test.each([
  ['imp_output', 'still running', []],
  ['imp_stop', 'Stopped.', ['sleepy:15']],
] as const)('it allows %s while work on the imp is parked', async (tool, expected, signals) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.rootClient, { name: 'oak' });
  const command = await ctx.startCommand('oak', 'sleepy');

  const id = await seedOperation(ctx.db, {
    kind: 'wood.join',
    targetId: imp.id,
    params: {},
    state: 'queued',
    nowMs: ctx.clock.now(),
  });

  await ctx.operations.run(id);

  await expect(ctx.rootClient.imps.wake({ name: imp.id })).rejects.toMatchObject({
    code: 'PARKED',
  });

  const answer = await ctx.call(tool, {
    command,
    ...(tool === 'imp_output' && { waitSeconds: 0 }),
  });

  expect([answer, ctx.guest.signals]).toStrictEqual([
    expect.stringContaining(expected),
    [...signals],
  ]);
});

test('it refuses a substituted ID and missing permission before reading or cancelling', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.rootClient, { name: 'oak' });
  const command = await ctx.startCommand('oak', 'sleepy');

  const requested: string[] = [];

  const forward = async (request: Request) => {
    const body = await request.clone().text();

    requested.push(body);

    return ctx.sendToImpd(request);
  };

  const mismatched = startStubImpdRelease(ctx.stack, forward, {
    withFields: { 'imps/get': { id: '0199a000-0000-7000-8000-000000000007' } },
  });

  const previous = startStubImpdRelease(ctx.stack, forward, {
    withoutFields: { 'imps/get': ['canExec'] },
  });

  const output = await ctx.call(
    'imp_output',
    { command, waitSeconds: 0 },
    'first',
    ctx.buildReleaseClient(mismatched.url),
  );

  const stopped = await ctx.call(
    'imp_stop',
    { command },
    'first',
    ctx.buildReleaseClient(previous.url),
  );

  expect([output, stopped, ctx.guest.signals, requested]).toStrictEqual([
    expect.stringContaining('FORBIDDEN'),
    expect.stringContaining('FORBIDDEN'),
    [],
    [expect.stringContaining(imp.id), expect.stringContaining(imp.id)],
  ]);
});

test.each([
  ['a transient failure', 503],
  ['a missing permission', 200],
] as const)(
  'it stops a running command and withholds output after %s on the first access check',
  async (_reason, status) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.rootClient, { name: 'oak' });

    const release = startStubImpdRelease(
      ctx.stack,
      (request) => {
        if (status === 503 && new URL(request.url).pathname.endsWith('/imps/get')) {
          return Promise.resolve(new Response('try later', { status }));
        }

        return ctx.sendToImpd(request);
      },
      { withoutFields: { 'imps/get': ['canExec'] } },
    );

    const pending = ctx.call(
      'imp_exec',
      { imp: 'oak', command: 'waiting', waitSeconds: 4 },
      'first',
      ctx.buildReleaseClient(release.url),
    );

    await waitFor(() => {
      expect(ctx.guest.requests).toHaveLength(1);
    });

    ctx.after.fire(4000);

    const result = await pending;

    expect([result, ctx.guest.signals, ctx.after.countPending(600_000)]).toStrictEqual([
      expect.stringContaining('"isError":true'),
      ['waiting:15'],
      0,
    ]);

    expect(result).not.toContain('private result');
  },
);

test('it withholds final output after access ends during cancellation', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'oak' });

  const token = await ctx.rootClient.tokens.create({
    name: 'observer',
    scope: 'exec',
    imps: ['oak'],
  });

  const client = createImpClient({ url: ctx.url, token: token.secret });

  const command = await ctx.startCommand('oak', 'stubborn', client);

  const stopping = ctx.call('imp_stop', { command }, 'first', client);

  await waitFor(() => {
    expect(ctx.guest.signals).toContain('stubborn:15');
  });

  await ctx.rootClient.tokens.remove({ name: 'observer' });

  ctx.after.fire(50);

  await expect(stopping).resolves.toContain('UNAUTHORIZED');
});
