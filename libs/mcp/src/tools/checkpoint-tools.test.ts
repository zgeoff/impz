import { expect, onTestFinished, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { buildImpGuard } from '../imp-guard';
import { createMcpServer } from '../test-utils/create-mcp-server';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    rootToken: 'root-token',
    frozenClockMs: Date.UTC(2026, 0, 1),
  });

  const sendToImpd = (request: Request) => harness.impd.api.app.handle(request);
  const mcp = createMcpServer({ version: '1.2.3', clock: harness.clock });

  stack.defer(() => mcp.close());

  const sent: unknown[] = [];

  return {
    createTestImage: harness.createTestImage,
    rootClient: createImpClient({
      url: 'http://impd.test',
      token: 'root-token',
      fetch: sendToImpd,
    }),
    sendToImpd,
    mcp,
    sent,
    reply: (message: string) => {
      sent.push(JSON.parse(message));
    },
  };
}

test.each([
  ['a running', []],
  ['a sleeping', ['sleep']],
  ['a stopped', ['stop']],
] as const)('it takes a checkpoint of %s imp', async (_state, transitions) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  for (const transition of transitions) {
    await ctx.rootClient.imps[transition]({ name: 'dev', waitSeconds: 25 });
  }

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_checkpoint', arguments: { imp: 'dev', label: 'cp1' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({
        url: 'http://impd.test',
        token: 'root-token',
        fetch: ctx.sendToImpd,
      }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const checkpoints = await ctx.rootClient.checkpoints.list({ name: 'dev' });

  expect(checkpoints).toHaveLength(1);
  expect(checkpoints).toPartiallyContain({ label: 'cp1' });

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: 'Saved cp1 on dev.' }],
        isError: false,
      },
    },
  ]);
});

test.each([
  ['a running', []],
  ['a sleeping', ['sleep']],
  ['a stopped', ['stop']],
] as const)('it lists the checkpoints of %s imp', async (_state, transitions) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.rootClient.checkpoints.create({ name: 'dev', label: 'cp1', waitSeconds: 25 });

  for (const transition of transitions) {
    await ctx.rootClient.imps[transition]({ name: 'dev', waitSeconds: 25 });
  }

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_list_checkpoints', arguments: { imp: 'dev' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({
        url: 'http://impd.test',
        token: 'root-token',
        fetch: ctx.sendToImpd,
      }),
      guard: buildImpGuard({ all: true }),
      scope: 'read',
    },
  );

  const checkpoints = await ctx.rootClient.checkpoints.list({ name: 'dev' });

  expect(checkpoints).toPartiallyContain({ label: 'cp1' });

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.stringContaining('cp1  ') }],
        isError: false,
      },
    },
  ]);
});

test.each([
  ['a running', []],
  ['a sleeping', ['sleep']],
  ['a stopped', ['stop']],
] as const)('it restores %s imp to a checkpoint', async (_state, transitions) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.rootClient.checkpoints.create({ name: 'dev', label: 'cp1', waitSeconds: 25 });

  for (const transition of transitions) {
    await ctx.rootClient.imps[transition]({ name: 'dev', waitSeconds: 25 });
  }

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_restore', arguments: { imp: 'dev', checkpoint: 'cp1' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({
        url: 'http://impd.test',
        token: 'root-token',
        fetch: ctx.sendToImpd,
      }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const restored = await ctx.rootClient.imps.get({ name: 'dev' });

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: `Restored dev from cp1 (${restored.state}).` }],
        isError: false,
      },
    },
  ]);
});

test.each([
  ['a running', []],
  ['a sleeping', ['sleep']],
  ['a stopped', ['stop']],
] as const)('it deletes a checkpoint of %s imp', async (_state, transitions) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.rootClient.checkpoints.create({ name: 'dev', label: 'cp1', waitSeconds: 25 });

  for (const transition of transitions) {
    await ctx.rootClient.imps[transition]({ name: 'dev', waitSeconds: 25 });
  }

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_delete_checkpoint', arguments: { imp: 'dev', checkpoint: 'cp1' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({
        url: 'http://impd.test',
        token: 'root-token',
        fetch: ctx.sendToImpd,
      }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  const remaining = await ctx.rootClient.checkpoints.list({ name: 'dev' });

  expect(remaining).toStrictEqual([]);

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: 'Deleted cp1 on dev.' }],
        isError: false,
      },
    },
  ]);
});

test('it answers a restore to a checkpoint that does not exist with an isError result', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_restore', arguments: { imp: 'dev', checkpoint: 'nope' } },
    }),
    {
      reply: ctx.reply,
      client: createImpClient({
        url: 'http://impd.test',
        token: 'root-token',
        fetch: ctx.sendToImpd,
      }),
      guard: buildImpGuard({ all: true }),
      scope: 'manage',
    },
  );

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: expect.stringMatching(/^NOT_FOUND: /u) }],
        isError: true,
      },
    },
  ]);
});
