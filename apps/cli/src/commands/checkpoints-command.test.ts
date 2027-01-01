import { expect, onTestFinished, test } from 'bun:test';
import { buildImagePaths, buildMockNewImage, createImage } from '@impz/daemon/test-utils';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startImpdHost } from '../test-utils/start-impd-host';

test('it refuses checkpoints remove with no checkpoint as a usage error', async () => {
  const result = await runCLIInProcess({
    args: ['checkpoints', 'remove', 'box'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: '{"error":{"kind":"usage","message":"missing CHECKPOINT (see --help)"}}\n',
    code: 2,
  });
});

test.each(['pin', 'unpin'])(
  'it refuses checkpoints %s with too many arguments as a usage error',
  async (verb) => {
    const result = await runCLIInProcess({
      args: ['checkpoints', verb, 'box', 'one', 'two', '--human'],
      env: { IMP_URL: 'http://127.0.0.1:1' },
    });

    expect(result).toStrictEqual({
      stdout: '',
      stderr: `impz: unexpected argument two for checkpoints ${verb} (see --help)\n`,
      code: 2,
    });
  },
);

test.each(['pin', 'unpin'])('it checkpoints an imp named %s', async (name) => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const box = await startImpdHost(stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);
  await createReadyImp(box.client, { name });

  const result = await runCLIInProcess({
    args: ['checkpoints', 'create', name, '--human'],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const listed = await box.client.checkpoints.list({ name });

  expect(result.code).toBe(0);
  expect(listed).toHaveLength(1);
});

test('it prints the checkpoint it makes as one line of JSON', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const box = await startImpdHost(stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  const result = await runCLIInProcess({
    args: ['checkpoints', 'create', 'dev', 'before'],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  expect(result.stdout.split('\n')).toStrictEqual([expect.any(String), '']);
  expect(JSON.parse(result.stdout)).toMatchObject({ label: 'before' });
});

test('it prints the checkpoints of an imp as a table with --human', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const box = await startImpdHost(stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  await box.client.checkpoints.create({ name: 'dev', label: 'before', waitSeconds: 25 });

  const result = await runCLIInProcess({
    args: ['checkpoints', 'list', 'dev', '--human'],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const [header, row] = result.stdout.split('\n');

  expect(header).toStartWith('ID');
  expect(row).toInclude('before');
});

test('it prints {} for a pin, which has nothing to say', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const box = await startImpdHost(stack, { env: {} });

  await box.createTestImage('base');

  await createReadyImp(box.client, { name: 'dev' });

  await box.client.checkpoints.create({ name: 'dev', label: 'before', waitSeconds: 25 });

  const result = await runCLIInProcess({
    args: ['checkpoints', 'pin', 'dev', 'before'],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  expect(result).toStrictEqual({ stdout: '{}\n', stderr: '', code: 0 });
});
