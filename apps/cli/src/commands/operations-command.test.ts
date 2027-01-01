import { expect, onTestFinished, test } from 'bun:test';
import { copyFile } from 'node:fs/promises';
import { waitForOperation } from '@impz/client';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { buildStubSignals } from '../test-utils/build-stub-signals';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startImpdHost } from '../test-utils/start-impd-host';

async function setupTest(options: Pick<TestImpdOptions, 'cloneDisk'> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const box = await startImpdHost(stack, { env: {}, ...options });

  await box.createTestImage('base');

  return {
    ...box,
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
    startCreate: async (input: Parameters<typeof box.client.imps.create>[0]) => {
      const begun = await box.client.imps.create(input);

      return box.client.operations.get({ id: begun.operationID ?? '' });
    },
  };
}

test('#wait picks up a create that Ctrl-C stopped waiting for', async () => {
  const gate = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      await gate.promise;
      await copyFile(source, target);
    },
  });

  const signals = buildStubSignals();
  const liveOutput = { stdout: '', stderr: '' };

  const creating = runCLIInProcess({
    args: ['create', 'dev', '--image', 'base', '--human'],
    env: ctx.env,
    signals: signals.signals,
    isStderrTerminal: true,
    liveOutput,
  });

  await waitFor(() => {
    expect(liveOutput.stderr).toContain('impz: disk');
  });

  signals.send('SIGINT');

  const interrupted = await creating;
  const [operation] = await ctx.client.operations.list();

  const id = operation?.id ?? '';

  gate.resolve(undefined);

  const waited = await runCLIInProcess({
    args: ['operations', 'wait', id, '--human'],
    env: ctx.env,
  });

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(interrupted).toStrictEqual({
    stdout: '',
    stderr: `impz: disk\nimpz: the wait ended but the work goes on; run impz operations wait ${id}\n`,
    code: 130,
  });

  expect(waited).toMatchObject({ stdout: expect.stringContaining('succeeded'), code: 0 });
  expect(imp.state).toBe('running');
  expect(signals.listening()).toStrictEqual([]);
});

test('#wait fails with the reason of an operation that failed', async () => {
  const ctx = await setupTest({ cloneDisk: () => Promise.reject(new Error('the pool is full')) });
  const operation = await ctx.startCreate({ name: 'dev', image: 'base' });

  const result = await runCLIInProcess({
    args: ['operations', 'wait', operation.id, '--human'],
    env: ctx.env,
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: CREATE_FAILED: the pool is full\n',
    code: 1,
  });
});

test('#get prints an operation and its steps', async () => {
  const ctx = await setupTest();
  const operation = await ctx.startCreate({ name: 'dev', image: 'base' });

  await waitForOperation(ctx.client, operation.id);

  const result = await runCLIInProcess({
    args: ['operations', 'get', operation.id, '--human'],
    env: ctx.env,
  });

  expect(result).toMatchObject({ stderr: '', code: 0 });

  expect(result.stdout.replaceAll(/\d{4}-\S+Z/gv, '<time>').split('\n')).toStrictEqual([
    `operation  ${operation.id}`,
    'kind       imp.create',
    `imp        ${operation.impId ?? ''}`,
    'state      succeeded',
    'created    <time>',
    'ended      <time>',
    '',
    'STEP    STATE      STARTED                   ENDED',
    'disk    succeeded  <time>  <time>',
    'boot    succeeded  <time>  <time>',
    'finish  succeeded  <time>  <time>',
    '',
  ]);
});

test('#list prints one row for each operation', async () => {
  const ctx = await setupTest();
  const operation = await ctx.startCreate({ name: 'dev', image: 'base' });

  await waitForOperation(ctx.client, operation.id);

  const result = await runCLIInProcess({ args: ['operations', 'list', '--human'], env: ctx.env });

  const [, row] = result.stdout.split('\n');

  expect(row).toStartWith(`${operation.id}  imp.create  ${operation.impId ?? ''}  succeeded  -`);
});

test('#cancel stops a create and removes its imp', async () => {
  const gate = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      await gate.promise;
      await copyFile(source, target);
    },
  });

  const operation = await ctx.startCreate({ name: 'dev', image: 'base' });

  const result = await runCLIInProcess({
    args: ['operations', 'cancel', operation.id],
    env: ctx.env,
  });

  gate.resolve(undefined);

  await expect(waitForOperation(ctx.client, operation.id)).rejects.toMatchObject({
    code: 'cancelled',
  });

  const imps = await ctx.client.imps.list();

  expect(JSON.parse(result.stdout)).toMatchObject({ id: operation.id, cancelRequested: true });
  expect(imps).toStrictEqual([]);
});
