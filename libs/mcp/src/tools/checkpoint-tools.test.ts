import { expect, onTestFinished, test } from 'bun:test';
import { copyFile } from 'node:fs/promises';
import { createImpClient } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { buildImpGuard } from '../imp-guard';
import { createMcpServer } from '../test-utils/create-mcp-server';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let isHeld = false;

  const harness = await startTestImpd(stack, {
    rootToken: 'root-token',
    frozenClockMs: Date.UTC(2026, 0, 1),
    cloneDisk: async (source, target) => {
      if (isHeld) {
        reached.resolve();

        await released.promise;
      }

      await copyFile(source, target);
    },
  });

  const sendToImpd = (request: Request) => harness.impd.api.app.handle(request);
  const mcp = createMcpServer({ version: '1.2.3', clock: harness.clock });

  stack.defer(() => mcp.close());

  const sent: unknown[] = [];

  return {
    createTestImage: harness.createTestImage,
    advance: harness.advance,
    fake: harness.fake,
    holdDiskCopies: () => {
      isHeld = true;

      return { reached: reached.promise, release: released.resolve };
    },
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

test('it says why an imp did not boot after its restore', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.rootClient.checkpoints.create({ name: 'dev', label: 'cp1', waitSeconds: 25 });

  ctx.fake.queue('boot', 'fail');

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

  invariant(restored.error !== undefined);

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: `Restored dev from cp1 (error).\n${restored.error}` }],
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

test('it gives the reference of a checkpoint that takes over 25 seconds', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  const held = ctx.holdDiskCopies();

  const receiving = ctx.mcp.receive(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'imp_checkpoint', arguments: { imp: 'dev', label: 'late' } },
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

  await held.reached;

  ctx.advance(25_000);
  held.release();

  await receiving;

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: 'Saved late on dev.' }], isError: false },
    },
  ]);
});

test('it says that a restore of over 50 seconds is pending', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.rootClient, { name: 'dev' });

  await ctx.rootClient.checkpoints.create({ name: 'dev', label: 'cp1', waitSeconds: 25 });

  const held = ctx.fake.hold('boot');

  const receiving = ctx.mcp.receive(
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

  await held.reached;

  ctx.advance(50_000);

  await receiving;

  held.release();

  expect(ctx.sent).toStrictEqual([
    {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: 'pending: impd is still restoring dev. Call imp_inspect to see its state.',
          },
        ],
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
