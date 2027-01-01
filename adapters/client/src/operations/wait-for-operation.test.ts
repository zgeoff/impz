import { expect, onTestFinished, test } from 'bun:test';
import { copyFile } from 'node:fs/promises';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { OperationError } from './operation-error';
import { waitForOperation } from './wait-for-operation';

async function setupTest(options: Pick<TestImpdOptions, 'cloneDisk'> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, options);

  await ctx.createTestImage('ubuntu');

  return ctx;
}

test('it returns an operation that succeeded, and reports each step once, in order', async () => {
  const ctx = await setupTest();
  const created = await ctx.client.imps.startCreate({ name: 'dev' });

  const steps: string[] = [];

  const ended = await waitForOperation(ctx.client, created.id, {
    onStep: (step) => {
      steps.push(step.name);
    },
  });

  expect([ended.id, ended.state]).toStrictEqual([created.id, 'succeeded']);
  expect(steps).toStrictEqual(['disk', 'boot', 'finish']);
});

test('it throws the code and the reason of an operation that failed', async () => {
  const ctx = await setupTest({ cloneDisk: () => Promise.reject(new Error('the pool is full')) });
  const created = await ctx.client.imps.startCreate({ name: 'dev' });

  const waiting = waitForOperation(ctx.client, created.id);

  await expect(waiting).rejects.toBeInstanceOf(OperationError);

  await expect(waiting).rejects.toMatchObject({
    code: 'CREATE_FAILED',
    message: 'the pool is full',
    operation: { id: created.id, state: 'failed' },
  });
});

test('it ends the wait on its signal and leaves the operation running', async () => {
  const gate = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      await gate.promise;
      await copyFile(source, target);
    },
  });

  const created = await ctx.client.imps.startCreate({ name: 'dev' });

  const stopper = new AbortController();

  const waiting = waitForOperation(ctx.client, created.id, {
    signal: stopper.signal,
    onStep: () => {
      stopper.abort();
    },
  });

  await expect(waiting).rejects.toThrow();

  gate.resolve(undefined);

  const ended = await waitForOperation(ctx.client, created.id);

  expect(ended.state).toBe('succeeded');
});
