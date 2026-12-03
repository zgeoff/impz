import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPartHashes } from './run-part-hashes';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'impd-hash-test-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { directory };
}

test('#runPartHashes returns the size and sha256 of each file in order', async () => {
  const ctx = await setupTest();

  await writeFile(join(ctx.directory, 'one'), 'abc');
  await writeFile(join(ctx.directory, 'two'), '');

  const hashes = await runPartHashes([join(ctx.directory, 'one'), join(ctx.directory, 'two')]);

  expect(hashes).toStrictEqual([
    {
      sizeBytes: 3,
      sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    },
    {
      sizeBytes: 0,
      sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    },
  ]);
});

test('#runPartHashes rejects a file that does not exist', async () => {
  const ctx = await setupTest();

  expect(runPartHashes([join(ctx.directory, 'missing')])).rejects.toThrow();
});

test('#runPartHashes runs the hash at idle I/O priority and the lowest CPU priority', async () => {
  const ctx = await setupTest();

  const path = join(ctx.directory, 'one');

  await writeFile(path, 'abc');

  const argvs: (readonly string[])[] = [];

  await runPartHashes([path], (argv) => {
    argvs.push(argv);

    return Promise.resolve({
      exitCode: 0,
      stdout: `${'a'.repeat(64)}  ${path}\n`,
      stderr: '',
    });
  });

  expect(argvs).toStrictEqual([['ionice', '-c3', 'nice', '-n19', 'sha256sum', '--', path]]);
});
