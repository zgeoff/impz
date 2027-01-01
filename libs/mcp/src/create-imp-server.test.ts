import { expect, onTestFinished, test } from 'bun:test';
import { createImpClient, waitForOperation } from '@impz/client';
import { buildQueryGate, readImpByName } from '@impz/daemon/test-utils';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createStubShell } from '@impz/testing/stand-in/vm/create-stub-shell';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { INVALID_PARAMS, METHOD_NOT_FOUND } from '@modelcontextprotocol/server';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { createCallRegistry } from './create-call-registry';
import { PROTOCOL_VERSIONS, createImpServer } from './create-imp-server';
import { createCommandStore } from './exec/create-command-store';
import { buildImpGuard } from './imp-guard';
import { buildStubAfter } from './test-utils/build-stub-after';
import { buildStubRepeat } from './test-utils/build-stub-repeat';
import { createMcpServer } from './test-utils/create-mcp-server';

async function setupTest() {
  const gate = buildQueryGate('imps');

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    rootToken: 'root-token',
    frozenClockMs: Date.UTC(2026, 0, 1),
    wrapDatabase: (db) => gate.wrap(db),
  });

  const db = harness.db;
  const dataDir = harness.dataDir;
  const url = harness.url;
  const repeat = buildStubRepeat();
  const after = buildStubAfter();
  const clock = harness.clock;

  const mcp = createMcpServer({
    version: '1.2.3',
    clock,
    killGraceMs: 50,
    progressIntervalMs: 1000,
    repeat: repeat.repeat,
    after: after.after,
  });

  stack.defer(() => mcp.close());

  const sent: unknown[] = [];

  return {
    createTestImage: harness.createTestImage,
    db,
    dataDir,
    stack,
    url,
    client: createImpClient({ url, token: 'root-token' }),
    mcp,
    clock,
    advance: harness.advance,
    repeat,
    after,
    gate,
    sent,
    reply: (message: string) => {
      sent.push(JSON.parse(message));
    },
  };
}

test('it supports protocol versions 2025-11-25, 2025-06-18 and 2025-03-26, newest first', () => {
  expect(PROTOCOL_VERSIONS).toStrictEqual(['2025-11-25', '2025-06-18', '2025-03-26']);
});

test.each([['2025-11-25'], ['2025-06-18'], ['2025-03-26']])(
  'it agrees on the protocol version %s',
  async (version) => {
    const ctx = await setupTest();

    const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

    ctx.stack.defer(() => server.close());

    await server.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: version,
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
      {
        reply: ctx.reply,
        client: ctx.client,
        guard: buildImpGuard({ all: true }),
        scope: 'manage',
      },
    );

    expect(ctx.sent).toStrictEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'imp', title: 'imp', version: '1.2.3' },
          instructions: expect.any(String),
        },
      },
    ]);
  },
);

test('it offers the newest protocol version for one it does not support', async () => {
  const ctx = await setupTest();

  const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

  ctx.stack.defer(() => server.close());

  await server.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    }),
    { reply: ctx.reply, client: ctx.client, guard: buildImpGuard({ all: true }), scope: 'manage' },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'imp', title: 'imp', version: '1.2.3' },
        instructions: expect.any(String),
      },
    },
  ]);
});

test('it names the guard in the instructions it gives at initialize', async () => {
  const ctx = await setupTest();

  const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

  ctx.stack.defer(() => server.close());

  await server.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    }),
    {
      reply: ctx.reply,
      client: ctx.client,
      guard: buildImpGuard({ prefix: 'agent-' }),
      scope: 'manage',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'imp', title: 'imp', version: '1.2.3' },
        instructions: expect.stringContaining('You can use imps named agent-*.'),
      },
    },
  ]);
});

test.each([
  [
    'read',
    'You can use imps named home-*. Imps are persistent Linux computers that sleep when idle and wake on use. You can inspect computers, images and checkpoints.',
  ],
  [
    'exec',
    'You can use imps named home-*. Imps are persistent Linux computers that sleep when idle and wake on use. You can also run commands, work with files and put computers to sleep.',
  ],
  [
    'manage',
    'You can use imps named home-*. Imps are persistent Linux computers that sleep when idle and wake on use. Checkpoint before risky changes. Fork to try alternatives. Destroy only computers you no longer need.',
  ],
] as const)(
  'it names only the %s tools in the instructions it gives at initialize',
  async (scope, instructions) => {
    const ctx = await setupTest();

    const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

    ctx.stack.defer(() => server.close());

    await server.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
      {
        reply: ctx.reply,
        client: ctx.client,
        guard: buildImpGuard({ prefix: 'home-' }),
        scope,
      },
    );

    expect(ctx.sent).toStrictEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: '2025-11-25',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'imp', title: 'imp', version: '1.2.3' },
          instructions,
        },
      },
    ]);
  },
);

test('it lists every tool to a manage caller', async () => {
  const ctx = await setupTest();

  const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

  ctx.stack.defer(() => server.close());

  await server.receive(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), {
    reply: ctx.reply,
    client: ctx.client,
    guard: buildImpGuard({ all: true }),
    scope: 'manage',
  });

  const Tool = z.object({ name: z.string() });

  const tools = z.object({ result: z.object({ tools: z.array(Tool) }) }).parse(ctx.sent[0])
    .result.tools;

  expect(tools.map((tool) => tool.name)).toStrictEqual([
    'imp_list',
    'imp_create',
    'imp_destroy',
    'imp_sleep',
    'imp_inspect',
    'imp_fork',
    'imp_list_images',
    'operation_wait',
    'imp_exec',
    'imp_output',
    'imp_stop',
    'imp_read',
    'imp_edit',
    'imp_write',
    'imp_checkpoint',
    'imp_list_checkpoints',
    'imp_restore',
    'imp_delete_checkpoint',
  ]);
});

test('it lists only the read tools to a read caller on a server a manage caller opened', async () => {
  const ctx = await setupTest();

  const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

  ctx.stack.defer(() => server.close());

  await server.receive(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }), {
    reply: ctx.reply,
    client: ctx.client,
    guard: buildImpGuard({ all: true }),
    scope: 'manage',
  });

  await server.receive(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), {
    reply: ctx.reply,
    client: ctx.client,
    guard: buildImpGuard({ all: true }),
    scope: 'read',
  });

  const Tool = z.object({ name: z.string() });

  const tools = z.object({ result: z.object({ tools: z.array(Tool) }) }).parse(ctx.sent[1])
    .result.tools;

  expect(tools.map((tool) => tool.name)).toStrictEqual([
    'imp_list',
    'imp_inspect',
    'imp_list_images',
    'operation_wait',
    'imp_list_checkpoints',
  ]);
});

test('it marks the destructive tools with a destructive hint', async () => {
  const ctx = await setupTest();

  const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

  ctx.stack.defer(() => server.close());

  await server.receive(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), {
    reply: ctx.reply,
    client: ctx.client,
    guard: buildImpGuard({ all: true }),
    scope: 'manage',
  });

  const Annotations = z.object({ destructiveHint: z.boolean().optional() });
  const Tool = z.object({ name: z.string(), annotations: Annotations });

  const tools = z.object({ result: z.object({ tools: z.array(Tool) }) }).parse(ctx.sent[0])
    .result.tools;

  expect(
    tools.filter((tool) => tool.annotations.destructiveHint === true).map((tool) => tool.name),
  ).toStrictEqual([
    'imp_destroy',
    'imp_fork',
    'imp_exec',
    'imp_stop',
    'imp_edit',
    'imp_write',
    'imp_restore',
    'imp_delete_checkpoint',
  ]);
});

test('it gives every tool an object input schema', async () => {
  const ctx = await setupTest();

  const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

  ctx.stack.defer(() => server.close());

  await server.receive(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), {
    reply: ctx.reply,
    client: ctx.client,
    guard: buildImpGuard({ all: true }),
    scope: 'manage',
  });

  const Tool = z.object({ inputSchema: z.object({ type: z.string() }) });

  const tools = z.object({ result: z.object({ tools: z.array(Tool) }) }).parse(ctx.sent[0])
    .result.tools;

  expect(tools).toSatisfyAll((tool: (typeof tools)[number]) => tool.inputSchema.type === 'object');
});

test('it describes every input field of every tool', async () => {
  const ctx = await setupTest();

  const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

  ctx.stack.defer(() => server.close());

  await server.receive(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), {
    reply: ctx.reply,
    client: ctx.client,
    guard: buildImpGuard({ all: true }),
    scope: 'manage',
  });

  const Property = z.object({ description: z.string().optional() });
  const InputSchema = z.object({ properties: z.record(z.string(), Property).optional() });
  const Tool = z.object({ name: z.string(), inputSchema: InputSchema });

  const tools = z.object({ result: z.object({ tools: z.array(Tool) }) }).parse(ctx.sent[0])
    .result.tools;

  const undescribed = tools.flatMap((tool) =>
    Object.entries(tool.inputSchema.properties ?? {})
      .filter(([, property]) => property.description === undefined)
      .map(([field]) => `${tool.name}.${field}`),
  );

  expect(undescribed).toBeEmpty();
});

test('it answers ping with an empty result', async () => {
  const ctx = await setupTest();

  const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

  ctx.stack.defer(() => server.close());

  await server.receive(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }), {
    reply: ctx.reply,
    client: ctx.client,
    guard: buildImpGuard({ all: true }),
    scope: 'manage',
  });

  expect(ctx.sent).toStrictEqual([{ jsonrpc: '2.0', id: 1, result: {} }]);
});

test('it answers an unknown method with a method-not-found error', async () => {
  const ctx = await setupTest();

  const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

  ctx.stack.defer(() => server.close());

  await server.receive(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/list' }), {
    reply: ctx.reply,
    client: ctx.client,
    guard: buildImpGuard({ all: true }),
    scope: 'manage',
  });

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      error: { code: METHOD_NOT_FOUND, message: 'unknown method: resources/list' },
    },
  ]);
});

test('it answers a call of an unknown tool with an invalid-params error', async () => {
  const ctx = await setupTest();

  const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

  ctx.stack.defer(() => server.close());

  await server.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_teleport', arguments: {} },
    }),
    { reply: ctx.reply, client: ctx.client, guard: buildImpGuard({ all: true }), scope: 'manage' },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      error: { code: INVALID_PARAMS, message: 'Tool imp_teleport not found' },
    },
  ]);
});

test('it refuses a call whose id a running call holds with an invalid-params error', async () => {
  const ctx = await setupTest();

  const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

  ctx.stack.defer(() => server.close());

  const context = {
    reply: ctx.reply,
    client: ctx.client,
    guard: buildImpGuard({ all: true }),
    scope: 'manage',
  } as const;

  ctx.gate.arm();

  const running = server.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'imp_list', arguments: {} },
    }),
    context,
  );

  await ctx.gate.reached;

  await server.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'imp_list', arguments: {} },
    }),
    context,
  );

  const sentWhileRunning = [...ctx.sent];

  ctx.gate.release();

  await running;

  expect(sentWhileRunning).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 7,
      error: { code: INVALID_PARAMS, message: 'request 7 is already running' },
    },
  ]);
});

test('it still answers a create whose cancel arrives before the create starts', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

  ctx.stack.defer(() => server.close());

  const context = {
    reply: ctx.reply,
    client: ctx.client,
    guard: buildImpGuard({ all: true }),
    scope: 'manage',
  } as const;

  await server.receive('{"jsonrpc":"2.0","id":0,"method":"ping"}', {
    ...context,
    reply: () => {},
  });

  const created = server.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_create', arguments: { name: 'box' } },
    }),
    context,
  );

  const cancelled = server.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 1 },
    }),
    context,
  );

  await Promise.all([created, cancelled]);

  expect(ctx.sent).toMatchObject([
    {
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: expect.any(String) }] },
    },
  ]);
});

test('it cancels the first call after refusing a second with its id', async () => {
  const ctx = await setupTest();

  const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

  ctx.stack.defer(() => server.close());

  const context = {
    reply: ctx.reply,
    client: ctx.client,
    guard: buildImpGuard({ all: true }),
    scope: 'manage',
  } as const;

  ctx.gate.arm();

  const running = server.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'imp_list', arguments: {} },
    }),
    context,
  );

  await ctx.gate.reached;

  await server.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'imp_list', arguments: {} },
    }),
    context,
  );

  await server.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 7 },
    }),
    context,
  );

  ctx.gate.release();

  await running;

  // The SDK sends no answer to a cancelled call.
  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 7,
      error: { code: INVALID_PARAMS, message: 'request 7 is already running' },
    },
  ]);
});

test('it runs a call that reuses the id of a call cancelled while its arguments were refused', async () => {
  const ctx = await setupTest();

  const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

  ctx.stack.defer(() => server.close());

  const context = {
    reply: ctx.reply,
    client: ctx.client,
    guard: buildImpGuard({ all: true }),
    scope: 'manage',
  } as const;

  await server.receive('{"jsonrpc":"2.0","id":0,"method":"ping"}', {
    ...context,
    reply: () => {},
  });

  // The SDK sends a cancelled call no answer, and a refused call never
  // starts, so nothing resolves this receive.
  ignoreRejection(
    server.receive(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'imp_list', arguments: { outer: true } },
      }),
      context,
    ),
    'nothing answers a cancelled call, so this never settles',
  );

  await server.receive(
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } }),
    context,
  );

  await server.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'imp_list', arguments: {} },
    }),
    context,
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 7,
      result: {
        content: [{ type: 'text', text: 'No matches.' }],
        isError: false,
      },
    },
  ]);
});

test.each([
  ['{"jsonrpc":"2.0","method":"notifications/initialized"}'],
  ['{"jsonrpc":"2.0","id":5,"result":{}}'],
])('it sends nothing for the message %s', async (line) => {
  const ctx = await setupTest();

  const server = createMcpServer({ version: '1.2.3', clock: ctx.clock });

  ctx.stack.defer(() => server.close());

  await server.receive(line, {
    reply: ctx.reply,
    client: ctx.client,
    guard: buildImpGuard({ all: true }),
    scope: 'manage',
  });

  expect(ctx.sent).toBeEmpty();
});

test('it answers a cancelled create with its operation, which goes on', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const context = {
    reply: ctx.reply,
    client: createImpClient({ url: ctx.url, token: 'root-token' }),
    guard: buildImpGuard({ prefix: 'agent-' }),
    scope: 'manage' as const,
  };

  ctx.gate.arm();

  const call = ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_create', arguments: {} },
    }),
    context,
  );

  await ctx.gate.reached;

  await ctx.mcp.receive(
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }),
    context,
  );

  const sentAtCancel = [...ctx.sent];

  ctx.gate.release();

  await call;

  const [operation] = await ctx.client.operations.list();

  invariant(operation);

  const made = await waitForOperation(ctx.client, operation.id);

  expect(sentAtCancel).toStrictEqual([]);
  expect(made.state).toBe('succeeded');

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: `pending: operation ${operation.id} is still creating the imp. Call operation_wait with this ID.`,
          },
        ],
        isError: false,
      },
    },
  ]);
});

test('it still answers a cancelled fork, so the agent learns the name of what it made', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'agent-src' });

  const context = {
    reply: ctx.reply,
    client: createImpClient({ url: ctx.url, token: 'root-token' }),
    guard: buildImpGuard({ prefix: 'agent-' }),
    scope: 'manage' as const,
  };

  ctx.gate.arm();

  const call = ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_fork', arguments: { source: 'agent-src' } },
    }),
    context,
  );

  await ctx.gate.reached;

  await ctx.mcp.receive(
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }),
    context,
  );

  const sentAtCancel = [...ctx.sent];

  ctx.gate.release();

  await call;

  const listed = await ctx.client.imps.list();

  const fork = listed.find((imp) => imp.name !== 'agent-src');

  invariant(fork);

  expect(sentAtCancel).toStrictEqual([]);
  expect(fork.name).toStartWith('agent-');

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.stringContaining(fork.name) }],
        isError: false,
      },
    },
  ]);
});

test('it still answers a cancelled restore, so the agent learns the state of the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'agent-src' });

  await ctx.client.checkpoints.create({ name: 'agent-src', label: 'cp', waitSeconds: 25 });

  const context = {
    reply: ctx.reply,
    client: createImpClient({ url: ctx.url, token: 'root-token' }),
    guard: buildImpGuard({ prefix: 'agent-' }),
    scope: 'manage' as const,
  };

  ctx.gate.arm();

  const call = ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_restore', arguments: { imp: 'agent-src', checkpoint: 'cp' } },
    }),
    context,
  );

  await ctx.gate.reached;

  await ctx.mcp.receive(
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }),
    context,
  );

  const sentAtCancel = [...ctx.sent];

  ctx.gate.release();

  await call;

  const restored = await ctx.client.imps.get({ name: 'agent-src' });

  expect(sentAtCancel).toStrictEqual([]);

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.stringContaining(restored.name) }],
        isError: false,
      },
    },
  ]);
});

test('it stops reporting progress for a cancelled call', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = createStubShell();

  await createReadyImp(ctx.client, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  await startTestGuest(buildTestVmPaths(ctx.dataDir, record.id).vsockSocket, {
    exec: guest.exec,
    stack: ctx.stack,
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
      id: 9,
      method: 'tools/call',
      params: {
        name: 'imp_exec',
        arguments: { imp: 'dev', command: 'stubborn' },
        _meta: { progressToken: 'p' },
      },
    }),
    context,
  );

  await waitFor(() => {
    invariant(guest.requests[0]);
  });

  ctx.repeat.tick(1000);

  await ctx.mcp.receive(
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9 } }),
    context,
  );

  ctx.repeat.tick(1000);

  await waitFor(() => {
    expect(ctx.after.countPending(50)).toBe(1);
  });

  ctx.after.fire(50);

  await call;

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: {
        progressToken: 'p',
        progress: 1,
        message: expect.stringMatching(/^still running after \d+ s$/u),
      },
    },
  ]);
});

test('it answers a call whose progress the client hung up on', async () => {
  const ctx = await setupTest();

  ctx.gate.arm();

  const call = ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'imp_list', arguments: {}, _meta: { progressToken: 'p' } },
    }),
    {
      reply: (message) => {
        if (message.includes('notifications/progress')) {
          throw new Error('the client hung up');
        }

        ctx.reply(message);
      },
      client: ctx.client,
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  await ctx.gate.reached;

  ctx.repeat.tick(1000);
  ctx.gate.release();

  await call;

  expect(ctx.sent).toStrictEqual([
    { jsonrpc: '2.0', id: 9, result: expect.objectContaining({ isError: false }) },
  ]);
});

test('it reports the seconds a call has run from the clock it was given', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const guest = createStubShell();

  await createReadyImp(ctx.client, { name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  await startTestGuest(buildTestVmPaths(ctx.dataDir, record.id).vsockSocket, {
    exec: guest.exec,
    stack: ctx.stack,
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
      id: 9,
      method: 'tools/call',
      params: {
        name: 'imp_exec',
        arguments: { imp: 'dev', command: 'stubborn' },
        _meta: { progressToken: 'p' },
      },
    }),
    context,
  );

  await waitFor(() => {
    invariant(guest.requests[0]);
  });

  ctx.advance(42_000);
  ctx.repeat.tick(1000);
  ctx.advance(18_000);
  ctx.repeat.tick(1000);

  await ctx.mcp.receive(
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9 } }),
    context,
  );

  await waitFor(() => {
    expect(ctx.after.countPending(50)).toBe(1);
  });

  ctx.after.fire(50);

  await call;

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: 'p', progress: 1, message: 'still running after 42 s' },
    },
    {
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: 'p', progress: 2, message: 'still running after 60 s' },
    },
  ]);
});

test('it reports progress on the clock when no repeat is given', async () => {
  const ctx = await setupTest();

  const server = createMcpServer({ version: '1.2.3', clock: ctx.clock, progressIntervalMs: 1000 });

  ctx.stack.defer(() => server.close());
  ctx.gate.arm();

  const running = server.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'imp_list', arguments: {}, _meta: { progressToken: 'p' } },
    }),
    {
      reply: ctx.reply,
      client: ctx.client,
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  await ctx.gate.reached;

  ctx.advance(1000);
  ctx.advance(1000);
  ctx.advance(1000);

  const sentWhileRunning = [...ctx.sent];

  ctx.gate.release();

  await running;

  expect(sentWhileRunning).toStrictEqual([
    {
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: 'p', progress: 1, message: 'still running after 1 s' },
    },
    {
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: 'p', progress: 2, message: 'still running after 2 s' },
    },
    {
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: 'p', progress: 3, message: 'still running after 3 s' },
    },
  ]);
});

test.each([[0], [-1000], [Number.NaN], [Number.POSITIVE_INFINITY]])(
  'it refuses a progress interval of %p ms',
  (progressIntervalMs) => {
    const after = buildStubAfter();
    const commands = createCommandStore(after.after);

    onTestFinished(() => commands.close());

    expect(() =>
      createImpServer(
        { version: '1.2.3', clock: createFakeClock(), progressIntervalMs, after: after.after },
        {
          client: createImpClient({ url: 'http://127.0.0.1:9', token: 'root-token' }),
          guard: buildImpGuard({ all: true }),
          scope: 'manage',
        },
        createCallRegistry(),
        commands,
      ),
    ).toThrowWithMessage(RangeError, /progressIntervalMs must be a positive number/u);
  },
);
