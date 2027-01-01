import { expect, onTestFinished, test } from 'bun:test';
import { copyFile } from 'node:fs/promises';
import { createImpClient } from '@impz/client';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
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

  return {
    client: impd.client,
    fake: impd.fake,
    url: impd.url,
    timers,
    callTool: async (
      name: string,
      args: Readonly<Record<string, unknown>>,
      guard = buildImpGuard({ all: true }),
      client = createImpClient({ url: impd.url, token: 'test-token' }),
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
