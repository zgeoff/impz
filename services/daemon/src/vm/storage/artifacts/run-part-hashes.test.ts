import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, mkdtemp, open, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { waitFor } from '@zgeoff/testing';
import { runPartHashes } from './run-part-hashes';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'impd-hash-test-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { directory, signal: new AbortController().signal };
}

test('#runPartHashes returns the size and sha256 of each file in order', async () => {
  const ctx = await setupTest();

  await writeFile(join(ctx.directory, 'one'), 'abc');
  await writeFile(join(ctx.directory, 'two'), '');

  const hashes = await runPartHashes(
    [join(ctx.directory, 'one'), join(ctx.directory, 'two')],
    ctx.signal,
    runCommand,
  );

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

test('#runPartHashes hashes a file whose path holds a backslash', async () => {
  const ctx = await setupTest();

  const folder = join(ctx.directory, String.raw`a\b`);

  await mkdir(folder);
  await writeFile(join(folder, 'one'), 'abc');

  const hashes = await runPartHashes([join(folder, 'one')], ctx.signal, runCommand);

  expect(hashes).toStrictEqual([
    {
      sizeBytes: 3,
      sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    },
  ]);
});

test('#runPartHashes rejects a file that does not exist', async () => {
  const ctx = await setupTest();

  await expect(
    runPartHashes([join(ctx.directory, 'missing')], ctx.signal, runCommand),
  ).rejects.toThrow();
});

test('#runPartHashes kills the running hash and settles when the signal aborts', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const fifo = join(ctx.directory, 'stuck');
  const made = Bun.spawnSync(['mkfifo', fifo]);

  expect(made.exitCode).toBe(0);

  // a writer that stays open keeps sha256sum blocked on its read until something kills it
  const writer = await open(fifo, 'r+');

  onTestFinished(() => writer.close());

  // the processes that hold the fifo as their stdin
  const readReaders = async (): Promise<string[]> => {
    const entries = await readdir('/proc');

    const readers = await Promise.all(
      entries
        .filter((entry) => /^\d+$/u.test(entry))
        .map(async (entry) => {
          const target = await readlink(`/proc/${entry}/fd/0`).catch(() => null);

          return target === fifo ? entry : null;
        }),
    );

    return readers.filter((entry) => entry !== null);
  };

  const hashing = runPartHashes([fifo], controller.signal, runCommand);
  const settling = Promise.allSettled([hashing]);

  await waitFor(async () => {
    const running = await readReaders();

    expect(running).toHaveLength(1);
  });

  controller.abort(new Error('stopped'));

  const settled = await settling;

  expect(settled.map((result) => result.status)).toStrictEqual(['rejected']);

  const readers = await readReaders();

  expect(readers).toStrictEqual([]);
});

test('#runPartHashes runs the hash at idle I/O priority and the lowest CPU priority', async () => {
  const ctx = await setupTest();

  const path = join(ctx.directory, 'one');

  await writeFile(path, 'abc');

  const argvs: (readonly string[])[] = [];

  await runPartHashes([path], ctx.signal, (argv) => {
    argvs.push(argv);

    return Promise.resolve({
      exitCode: 0,
      stdout: `${'a'.repeat(64)}  -\n`,
      stderr: '',
    });
  });

  expect(argvs.map((argv) => [argv.slice(0, 4), argv.at(-1)])).toStrictEqual([
    [['ionice', '-c3', 'nice', '-n19'], path],
  ]);
});
