import { expect, onTestFinished, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import { buildStubExecGuest, readImpByName, startStubExecAgent } from '@impz/daemon/test-utils';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { awaitWhileAdvancing } from '@impz/shared/test-utils/await-while-advancing';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { buildImpGuard } from '../imp-guard';
import { buildStubAfter } from '../test-utils/build-stub-after';
import { buildStubRepeat } from '../test-utils/build-stub-repeat';
import { createMcpServer } from '../test-utils/create-mcp-server';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { rootToken: 'root-token' });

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

  const sent: unknown[] = [];

  return {
    clock: harness.clock,
    advance: harness.advance,
    createTestImage: harness.createTestImage,
    db,
    dataDir,
    stack,
    url,
    rootClient: createImpClient({ url, token: 'root-token' }),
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

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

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

  expect(guest.requests).toMatchObject([
    { argv: ['/bin/sh', '-c', 'echo hi'], cwd: '/srv', env: ['GREETING=hi'] },
  ]);
});

test('it runs argv as it is, with stdin', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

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

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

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

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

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
            text: 'PRECONDITION_FAILED: the broker is not ready for this exec: the imp has no grant, so impd sets no broker variables',
          },
        ],
        isError: true,
      },
    },
  ]);

  expect(guest.requests).toStrictEqual([]);
});

test('it runs a command whose broker requirement impd meets, with the broker variables', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.rootClient.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-1' });
  await ctx.rootClient.grants.add({ name: 'dev', secret: 'gh' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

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

  expect(guest.requests).toMatchObject([
    {
      argv: ['echo', 'hi'],
      env: expect.arrayContaining([expect.stringMatching(/^HTTPS_PROXY=http:\/\//u)]),
    },
  ]);
});

test('it refuses an unknown requirement before anything runs', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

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

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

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

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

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

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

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

  const guest = buildStubExecGuest({ oldAgent: true });

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  const call = ctx.mcp.receive(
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

  expect(guest.requests).toMatchObject([{ argv: ['/bin/sh', '-c', 'sleepy'] }]);
});

test('it sends SIGKILL after the grace to a command that ignores SIGTERM', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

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

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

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

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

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

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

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

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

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

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  await ctx.rootClient.imps.stop({ name: 'dev' });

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

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  await ctx.rootClient.imps.stop({ name: 'dev' });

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

  const guest = buildStubExecGuest();

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  const agent = await startStubExecAgent(
    buildTestVmPaths(ctx.dataDir, record.id).vsockSocket,
    guest,
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  const limited = await ctx.rootClient.tokens.create({
    name: 'limited',
    scope: 'exec',
    imps: ['other-*'],
  });

  const restricted = createImpClient({ url: ctx.url, token: limited.secret });

  const call = async (
    name: string,
    args: Readonly<Record<string, unknown>>,
    key = 'first',
    client = ctx.rootClient,
  ) => {
    let response = '';

    await ctx.mcp.receive(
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

  const started = await call('imp_exec', { imp: 'dev', command: 'sleepy', waitSeconds: 0 });

  const command = /Command (?<id>[a-f0-9-]+) is still running/u.exec(started)?.groups?.['id'];

  invariant(command !== undefined);

  await waitFor(() => {
    expect(guest.requests).toHaveLength(1);
  });

  const denied = await call('imp_stop', { command }, 'second');

  expect(denied).toContain('Unknown or expired');

  const hidden = await call('imp_output', { command, waitSeconds: 0 }, 'first', restricted);

  expect(hidden).toContain('NOT_FOUND');

  const refused = await call('imp_stop', { command }, 'first', restricted);

  expect(refused).toContain('NOT_FOUND');

  const running = await call('imp_output', { command, waitSeconds: 0 });

  expect(running).toContain('still running');

  const stopped = await call('imp_stop', { command });

  expect(stopped).toContain('Stopped.');
  expect(guest.signals).toContain('sleepy:15');

  ctx.after.fire(600_000);

  const expired = await call('imp_output', { command });

  expect(expired).toContain('Unknown or expired');

  const large = await call('imp_exec', { imp: 'dev', command: 'flood 10000' });

  const id = /imp_output command ."(?<id>[a-f0-9-]+)/u.exec(large)?.groups?.['id'];

  invariant(id !== undefined);

  expect(large.length).toBeLessThan(4500);

  const replay = await call('imp_output', { command: id, offset: 2048 });

  expect(replay).toContain('offset 6144');
  expect(guest.requests).toHaveLength(2);

  const legacy: typeof ctx.rootClient = {
    ...ctx.rootClient,
    openExec: async (...args) => {
      const { impId, ...handle } = await ctx.rootClient.openExec(...args);

      expect(impId).toBe(record.id);

      return handle;
    },
  };

  const previous = await call('imp_exec', { imp: 'dev', command: 'flood 10000' }, 'first', legacy);

  const reference = /imp_output command ."(?<id>[a-f0-9-]+)/u.exec(previous)?.groups?.['id'];

  invariant(reference !== undefined);

  for (const tool of ['imp_output', 'imp_stop']) {
    const unavailable = await call(tool, { command: reference });

    expect(unavailable).toContain('Cannot confirm the original imp ID');
  }
});
