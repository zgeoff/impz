import { expect, onTestFinished, test } from 'bun:test';
import { symlinkSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import { createFilesTar } from '../../../test-utils/imps/create-files-tar';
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

    expect(writing).rejects.toMatchObject({ code: 'ENOSPC' });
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

  expect(writing).rejects.toMatchObject({ code: 'ENOSPC' });
});
