import { expect, onTestFinished, test } from 'bun:test';
import { buildImagePaths, buildMockNewImage, createImage } from '@impz/daemon/test-utils';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startImpdHost } from '../test-utils/start-impd-host';

test('it prints the usage of checkpoint rm with too few arguments instead of creating a checkpoint', async () => {
  const result = await runCLIInProcess({
    args: ['checkpoint', 'rm', 'box'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: usage: impz checkpoint rm <name> <checkpoint>\n',
    code: 2,
  });
});

test.each(['pin', 'unpin'])(
  'it prints the usage of checkpoint %s with too many arguments',
  async (verb) => {
    const result = await runCLIInProcess({
      args: ['checkpoint', verb, 'box', 'one', 'two'],
      env: { IMP_URL: 'http://127.0.0.1:1' },
    });

    expect(result).toStrictEqual({
      stdout: '',
      stderr: `impz: usage: impz checkpoint ${verb} <name> <checkpoint>\n`,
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
    args: ['checkpoint', name],
    env: { IMP_URL: box.url, IMP_TOKEN: box.rootToken },
  });

  const listed = await box.client.checkpoints.list({ name });

  expect(result.code).toBe(0);
  expect(listed).toHaveLength(1);
});
