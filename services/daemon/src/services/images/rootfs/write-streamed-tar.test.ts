import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { symlinkSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import { createFilesTar } from '../../../test-utils/services/create-files-tar';
import { countTreeBytes } from '../../../vm/storage/count-tree-bytes';
import { createTarStarter } from './create-tar-starter';
import { writeStreamedTar } from './write-streamed-tar';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'write-streamed-tar-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const tarPath = join(directory, 'root.tar');

  // every write to this device fails as a write to a full disk does
  symlinkSync('/dev/full', tarPath);

  return { directory, tarPath };
}

// Bun buffers a write under 4 KiB and fails its flush; a larger one fails on the write's own promise
test.each([512, 10_240])(
  'it rejects with the cause when a write of %i bytes to the tar fails',
  async (size) => {
    const ctx = await setupTest();

    const chunk = createFilesTar(ctx.directory, { motd: 'hello\n' }).subarray(0, size);

    const writing = writeStreamedTar({
      tarPath: ctx.tarPath,
      limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
      signal: new AbortController().signal,
      source: 'the export',
      run: runCommand,
      startTar: createTarStarter(Bun.spawn),
      countTreeBytes,
      startTimer: startRealTimer,
      runExport: async (onStdout) => {
        await onStdout(chunk);

        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });

    await expect(writing).rejects.toMatchObject({ code: 'ENOSPC' });
  },
);

test('it keeps the write failure when tar exits as soon as it is killed', async () => {
  const ctx = await setupTest();

  const exited = Promise.withResolvers<number>();

  const writing = writeStreamedTar({
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    source: 'the export',
    run: runCommand,
    startTar: () => ({
      stdin: { write: () => 0, flush: () => 0, end: () => 0 },
      stdout: new Blob([]).stream(),
      stderr: new Blob([]).stream(),
      exited: exited.promise,
      kill: () => {
        exited.resolve(143);
      },
    }),
    countTreeBytes,
    startTimer: startRealTimer,
    runExport: async (onStdout) => {
      await onStdout(new Uint8Array(10_240));

      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });

  await expect(writing).rejects.toMatchObject({ code: 'ENOSPC' });
});

test('it stops tar when the output file cannot be opened', async () => {
  const ctx = await setupTest();

  const startTar = createTarStarter(Bun.spawn);
  const tar = { hasExited: false };

  const writing = writeStreamedTar({
    // a folder cannot be opened for writing
    tarPath: ctx.directory,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    source: 'the export',
    run: runCommand,
    startTar: (argv) => {
      const started = startTar(argv);

      onTestFinished(() => {
        started.kill();
      });

      const readExit = async () => {
        await started.exited;

        tar.hasExited = true;
      };

      ignoreRejection(readExit(), 'the exit of tar never rejects');

      return started;
    },
    countTreeBytes,
    startTimer: startRealTimer,
    runExport: () => Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
  });

  await expect(writing).rejects.toMatchObject({ code: 'EISDIR' });

  await waitFor(() => {
    expect(tar.hasExited).toBe(true);
  });
});

test('it keeps the write failure when tar exits while the export is unwinding', async () => {
  const ctx = await setupTest();

  const exited = Promise.withResolvers<number>();

  const writing = writeStreamedTar({
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    source: 'the export',
    run: runCommand,
    startTar: () => ({
      stdin: { write: () => 0, flush: () => 0, end: () => 0 },
      stdout: new Blob([]).stream(),
      stderr: new Blob(['bad archive']).stream(),
      exited: exited.promise,
      kill: () => {},
    }),
    countTreeBytes,
    startTimer: startRealTimer,
    runExport: async (onStdout, signal) => {
      await onStdout(new Uint8Array(10_240)).catch(async (error: unknown) => {
        const aborted = Promise.withResolvers<undefined>();

        signal.addEventListener('abort', () => {
          aborted.resolve(undefined);
        });

        exited.resolve(2);

        await aborted.promise;

        throw error;
      });

      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });

  await expect(writing).rejects.toMatchObject({ code: 'ENOSPC' });
});

test('it keeps the write failure when closing the file fails after it', async () => {
  const ctx = await setupTest();

  // no real device fails the close after it has failed a write, so the close is made to fail
  const file = Bun.file(ctx.tarPath);
  const sink = file.writer();

  const spies = [
    spyOn(sink, 'end').mockImplementation(() => Promise.reject(new Error('cleanup EIO'))),
    spyOn(file, 'writer').mockReturnValue(sink),
    spyOn(Bun, 'file').mockReturnValueOnce(file),
  ];

  onTestFinished(async () => {
    for (const spy of spies) {
      spy.mockRestore();
    }

    await Promise.allSettled([sink.end()]);
  });

  const writing = writeStreamedTar({
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    source: 'the export',
    run: runCommand,
    startTar: createTarStarter(Bun.spawn),
    countTreeBytes,
    startTimer: startRealTimer,
    runExport: async (onStdout) => {
      await onStdout(new Uint8Array(10_240));

      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });

  await expect(writing).rejects.toMatchObject({ code: 'ENOSPC' });
});

test('it keeps the write failure when the listing turns unreadable after it', async () => {
  const ctx = await setupTest();

  const listing = new TransformStream<Uint8Array, Uint8Array>();

  const writer = listing.writable.getWriter();

  const writing = writeStreamedTar({
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    source: 'the export',
    run: runCommand,
    startTar: () => ({
      stdin: { write: () => 0, flush: () => 0, end: () => 0 },
      stdout: listing.readable,
      stderr: new Blob([]).stream(),
      exited: Promise.withResolvers<number>().promise,
      kill: () => {},
    }),
    countTreeBytes,
    startTimer: startRealTimer,
    runExport: async (onStdout, signal) => {
      await onStdout(new Uint8Array(10_240)).catch(async (error: unknown) => {
        const aborted = Promise.withResolvers<undefined>();

        signal.addEventListener('abort', () => {
          aborted.resolve(undefined);
        });

        await writer.write(new TextEncoder().encode('no tar listing\n'));

        await aborted.promise;

        throw error;
      });

      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });

  await expect(writing).rejects.toMatchObject({ code: 'ENOSPC' });
});

test('it keeps the failure to close the file when the listing turns unreadable after it', async () => {
  const ctx = await setupTest();

  const listing = new TransformStream<Uint8Array, Uint8Array>();

  const writer = listing.writable.getWriter();
  const killed = Promise.withResolvers<undefined>();

  const failure = new Error('close EIO');

  // no real device fails a close alone, so the close is made to fail
  const file = Bun.file(ctx.tarPath);
  const sink = file.writer();

  const spies = [
    spyOn(sink, 'end').mockImplementation(async () => {
      await writer.write(new TextEncoder().encode('no tar listing\n'));

      await killed.promise;

      throw failure;
    }),
    spyOn(file, 'writer').mockReturnValue(sink),
    spyOn(Bun, 'file').mockReturnValueOnce(file),
  ];

  onTestFinished(async () => {
    for (const spy of spies) {
      spy.mockRestore();
    }

    await Promise.allSettled([sink.end()]);
  });

  const writing = writeStreamedTar({
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    source: 'the export',
    run: runCommand,
    startTar: () => ({
      stdin: { write: () => 0, flush: () => 0, end: () => 0 },
      stdout: listing.readable,
      stderr: new Blob([]).stream(),
      exited: Promise.withResolvers<number>().promise,
      kill: () => {
        killed.resolve(undefined);
      },
    }),
    countTreeBytes,
    startTimer: startRealTimer,
    runExport: () => Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
  });

  await expect(writing).rejects.toBe(failure);
});
