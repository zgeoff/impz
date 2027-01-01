import { expect, onTestFinished, test } from 'bun:test';
import { copyFile } from 'node:fs/promises';
import { createImpClient } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { buildImpGuard } from '../imp-guard';
import { buildStubAfter } from '../test-utils/build-stub-after';
import { createMcpServer } from '../test-utils/create-mcp-server';

async function setupTest(options: Pick<TestImpdOptions, 'cloneDisk'> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const impd = await startTestImpd(stack, options);

  await impd.createTestImage('ubuntu');

  const timers = buildStubAfter();
  const mcp = createMcpServer({ version: '1.2.3', clock: impd.clock, after: timers.after });

  stack.defer(() => mcp.close());

  const waited = Promise.withResolvers<undefined>();

  const sendToImpd = (request: Request): Promise<Response> => {
    if (request.url.endsWith('/operations/wait')) {
      waited.resolve(undefined);
    }

    return fetch(request);
  };

  return {
    client: impd.client,
    fake: impd.fake,
    url: impd.url,
    advance: impd.advance,
    timers,

    // a tool has its answer from impd, and waits on the operation in it
    waitsOnOperation: waited.promise,
    callTool: async (
      name: string,
      args: Readonly<Record<string, unknown>>,
      guard = buildImpGuard({ all: true }),
      client = createImpClient({ url: impd.url, token: 'test-token', fetch: sendToImpd }),
    ): Promise<unknown> => {
      const sent: unknown[] = [];

      await mcp.receive(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
        {
          reply: (message: string) => {
            sent.push(JSON.parse(message));
          },
          client,
          guard,
          scope: 'manage',
        },
      );

      return sent[0];
    },
  };
}

test('it finishes the wait for a create that took over 50 seconds', async () => {
  const gate = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      await gate.promise;
      await copyFile(source, target);
    },
  });

  const creating = ctx.callTool('imp_create', { name: 'dev' });

  await waitFor(() => {
    expect(ctx.timers.countPending(50_000)).toBe(1);
  });

  ctx.timers.fire(50_000);

  const pending = await creating;
  const [operation] = await ctx.client.operations.list();

  const id = operation?.id ?? '';

  gate.resolve(undefined);

  const finished = await ctx.callTool('operation_wait', { operation: id });
  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(pending).toMatchObject({
    result: {
      content: [
        {
          text: `pending: operation ${id} is still creating the imp. Call operation_wait with this ID.`,
        },
      ],
      isError: false,
    },
  });

  expect(finished).toMatchObject({
    result: { content: [{ text: `Created dev (running).\n${imp.url}` }], isError: false },
  });
});

test.each([
  {
    change: 'restore',
    tool: 'imp_restore',
    args: { imp: 'dev', checkpoint: 'clean' },
    step: 'boot',
    doing: 'restoring dev',
    outcome: /^Operation \S+ succeeded\. dev is now running\.$/u,
  },
  {
    change: 'fork',
    tool: 'imp_fork',
    args: { source: 'dev', name: 'trial' },
    step: 'boot',
    doing: 'making trial',
    outcome: /^Created trial \(running\)\.\nhttp/u,
  },
  {
    change: 'sleep',
    tool: 'imp_sleep',
    args: { imp: 'dev' },
    step: 'sleep',
    doing: 'saving dev',
    outcome: /^Operation \S+ succeeded\. dev is now sleeping\.$/u,
  },
  {
    change: 'removal',
    tool: 'imp_destroy',
    args: { imp: 'dev' },
    step: 'stop',
    doing: 'destroying dev',
    outcome: /^Operation \S+ succeeded, and its imp is gone\.$/u,
  },
] as const)('it waits for a $change', async (row) => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.checkpoints.create({ name: 'dev', label: 'clean' });

  const held = ctx.fake.hold(row.step);
  const changing = ctx.callTool(row.tool, row.args);

  await held.reached;

  ctx.advance(25_000);

  await ctx.waitsOnOperation;

  ctx.timers.fire(50_000);

  const pending = await changing;

  // a fork stores a boot of its own beside the work that the tool waits on
  const id = /operation (?<id>\S+)/u.exec(JSON.stringify(pending))?.groups?.['id'] ?? '';
  const finishing = ctx.callTool('operation_wait', { operation: id });

  held.release();

  const finished = await finishing;

  expect(pending).toMatchObject({
    result: {
      content: [
        {
          text: expect.stringContaining(
            `pending: operation ${id} is still ${row.doing}. Call operation_wait with this ID.`,
          ),
        },
      ],
      isError: false,
    },
  });

  expect(finished).toMatchObject({
    result: { content: [{ text: expect.stringMatching(row.outcome) }], isError: false },
  });
});

test('it waits for a checkpoint and gives its reference', async () => {
  const gate = Promise.withResolvers<undefined>();
  const copying = Promise.withResolvers<undefined>();
  let isHeld = false;

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      if (isHeld) {
        copying.resolve(undefined);

        await gate.promise;
      }

      await copyFile(source, target);
    },
  });

  await createReadyImp(ctx.client, { name: 'dev' });

  isHeld = true;

  const saving = ctx.callTool('imp_checkpoint', { imp: 'dev', label: 'late' });

  await copying.promise;

  ctx.advance(25_000);

  await ctx.waitsOnOperation;

  ctx.timers.fire(50_000);

  const pending = await saving;
  const [operation] = await ctx.client.operations.list();

  const id = operation?.id ?? '';

  gate.resolve(undefined);

  // the wait finds the checkpoint after its work has ended too
  await waitFor(async () => {
    const checkpoints = await ctx.client.checkpoints.list({ name: 'dev' });

    expect(checkpoints).toHaveLength(1);
  });

  const finished = await ctx.callTool('operation_wait', { operation: id });

  expect(pending).toMatchObject({
    result: {
      content: [
        {
          text: `pending: operation ${id} is still saving the disk of dev. Call operation_wait with this ID.`,
        },
      ],
      isError: false,
    },
  });

  expect(finished).toMatchObject({
    result: { content: [{ text: 'Saved late on dev.' }], isError: false },
  });
});

test('it returns why an imp did not boot after its restore', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.checkpoints.create({ name: 'dev', label: 'clean' });

  ctx.fake.queue('boot', 'fail');

  const client = createImpClient({ url: ctx.url, token: 'test-token' });

  const restoring = await client.checkpoints.restore({ name: 'dev', checkpoint: 'clean' });

  const operation = restoring.operationID ?? '';

  const answer = await ctx.callTool('operation_wait', { operation });
  const imp = await client.imps.get({ name: 'dev' });

  invariant(imp.error !== undefined);

  expect(answer).toMatchObject({
    result: {
      content: [{ text: `Operation ${operation} succeeded. dev is now error.\n${imp.error}` }],
      isError: false,
    },
  });
});

test.each([
  { outcome: 'ready', boot: 'ok' },
  { outcome: 'failed', boot: 'fail' },
] as const)('it refuses a $outcome imp that is outside the guard', async (row) => {
  const ctx = await setupTest();

  ctx.fake.queue('boot', row.boot);

  const operation = await ctx.client.imps.startCreate({ name: 'prod' });

  const answer = await ctx.callTool(
    'operation_wait',
    { operation: operation.id },
    buildImpGuard({ prefix: 'agent-' }),
  );

  expect(answer).toMatchObject({
    result: { content: [{ text: expect.stringContaining('GUARD: ') }], isError: true },
  });
});

test('it hides why a create failed when it cannot look up the imp that the failure left', async () => {
  const ctx = await setupTest();

  ctx.fake.queue('boot', 'fail');

  const operation = await ctx.client.imps.startCreate({ name: 'prod' });

  const client = createImpClient({ url: ctx.url, token: 'test-token' });

  const answer = await ctx.callTool(
    'operation_wait',
    { operation: operation.id },
    buildImpGuard({ prefix: 'agent-' }),
    {
      ...client,
      imps: { ...client.imps, get: () => Promise.reject(new Error('the lookup was cut off')) },
    },
  );

  expect(answer).toMatchObject({
    result: {
      content: [{ text: expect.stringContaining('the lookup was cut off') }],
      isError: true,
    },
  });
});

test('it returns why a create failed', async () => {
  const ctx = await setupTest({ cloneDisk: () => Promise.reject(new Error('the pool is full')) });
  const operation = await ctx.client.imps.startCreate({ name: 'dev' });
  const answer = await ctx.callTool('operation_wait', { operation: operation.id });

  expect(answer).toMatchObject({
    result: { content: [{ text: 'CREATE_FAILED: the pool is full' }], isError: true },
  });
});
