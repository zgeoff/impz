import { expect, mock, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand, runStreamed } from '@impz/process-bun';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { updateEnv, waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { runChecked } from '../../../platform/process/run-checked';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import { createFilesTar } from '../../../test-utils/imps/create-files-tar';
import { createStubOciFetch } from '../../../test-utils/imps/create-stub-oci-fetch';
import { countTreeBytes } from '../../../vm/storage/count-tree-bytes';
import { ImageLimitError } from '../build/image-limit-error';
import { createTarStarter } from './create-tar-starter';
import { writeOciTar } from './write-oci-tar';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'write-oci-tar-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { directoryPath: directory, tarPath: join(directory, 'root.tar') };
}

test('it writes the tar oci-fetch exports to the staged file and reads its usage', async () => {
  const ctx = await setupTest();

  const ociFetch = createStubOciFetch({
    directory: ctx.directoryPath,
    images: [
      {
        ref: 'registry.test/builder@sha256:1',
        digest: 'sha256:1',
        exportTar: createFilesTar(ctx.directoryPath, { dockerd: 'builder\n' }),
      },
    ],
  });

  updateEnv('PATH', ociFetch.path);

  const usage = await writeOciTar({
    run: runCommand,
    ref: 'registry.test/builder@sha256:1',
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    grow: () => Promise.resolve(),
    runStreamed,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  const names = await runChecked(['tar', '-tf', ctx.tarPath], {}, runCommand);

  expect({ names, usage }).toStrictEqual({
    names: 'dockerd\n',
    usage: {
      bytes: 4096,
      allocatedBytes: 4096,
      inodes: 1,
      etc: 'missing',
      etcImp: 'missing',
      imageConfig: 'missing',
      implicitDirectories: [],
      linkFixes: [],
      attributeFixes: [],
    },
  });
});

test("it lists through the given tar starter with tar's listing flags", async () => {
  const ctx = await setupTest();

  const ociFetch = createStubOciFetch({
    directory: ctx.directoryPath,
    images: [
      {
        ref: 'registry.test/builder@sha256:1',
        digest: 'sha256:1',
        exportTar: createFilesTar(ctx.directoryPath, { dockerd: 'builder\n' }),
      },
    ],
  });

  const startTar = mock(createTarStarter(Bun.spawn));

  updateEnv('PATH', ociFetch.path);

  await writeOciTar({
    run: runCommand,
    ref: 'registry.test/builder@sha256:1',
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    grow: () => Promise.resolve(),
    runStreamed,
    startTar,
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(startTar).toHaveBeenCalledExactlyOnceWith([
    'tar',
    '-tvvR',
    '--numeric-owner',
    '--quoting-style=c',
    '-f',
    '-',
  ]);
});

test('it holds disk ahead of the tree in 256 MiB steps', async () => {
  const ctx = await setupTest();

  const ociFetch = createStubOciFetch({
    directory: ctx.directoryPath,
    images: [
      {
        ref: 'registry.test/builder@sha256:1',
        digest: 'sha256:1',
        exportTar: createFilesTar(ctx.directoryPath, { dockerd: 'builder\n' }),
      },
    ],
  });

  const holds: number[] = [];

  updateEnv('PATH', ociFetch.path);

  await writeOciTar({
    run: runCommand,
    ref: 'registry.test/builder@sha256:1',
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    grow: (totalBytes) => {
      holds.push(totalBytes);

      return Promise.resolve();
    },
    runStreamed,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(holds).toStrictEqual([256 * 1024 ** 2]);
});

test('it grows the hold with the written bytes that the given tree counter reads', async () => {
  const ctx = await setupTest();

  const ociFetch = createStubOciFetch({
    directory: ctx.directoryPath,
    images: [
      {
        ref: 'registry.test/builder@sha256:1',
        digest: 'sha256:1',
        exportTar: createFilesTar(ctx.directoryPath, { dockerd: 'builder\n' }),
      },
    ],
  });

  const grows: number[][] = [];

  updateEnv('PATH', ociFetch.path);

  await writeOciTar({
    run: runCommand,
    ref: 'registry.test/builder@sha256:1',
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    grow: (totalBytes, writtenBytes) => {
      grows.push([totalBytes, writtenBytes]);

      return Promise.resolve();
    },
    runStreamed,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes: () => Promise.resolve(4096),
  });

  expect(grows).toStrictEqual([[256 * 1024 ** 2, 4096]]);
});

test('it fails with the stderr of an export that fails', async () => {
  const ctx = await setupTest();

  const ociFetch = createStubOciFetch({ directory: ctx.directoryPath });

  updateEnv('PATH', ociFetch.path);

  const failure = await writeOciTar({
    run: runCommand,
    ref: 'registry.test/builder@sha256:1',
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    grow: () => Promise.resolve(),
    runStreamed,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  }).catch((error_: unknown) => error_);

  expect(failure).toStrictEqual(
    new Error(
      'oci-fetch export registry.test/builder@sha256:1: oci-fetch: fetch registry.test/builder@sha256:1: MANIFEST_UNKNOWN: manifest unknown',
    ),
  );
});

test('it stops a stalled export and fails the write when the signal aborts', async () => {
  const ctx = await setupTest();

  const ociFetch = createStubOciFetch({
    directory: ctx.directoryPath,
    images: [
      {
        ref: 'registry.test/builder@sha256:1',
        digest: 'sha256:1',
        exportTar: createFilesTar(ctx.directoryPath, { dockerd: 'builder\n' }),
        export: 'stall',
      },
    ],
  });

  updateEnv('PATH', ociFetch.path);

  const stop = new AbortController();

  const writing = writeOciTar({
    run: runCommand,
    ref: 'registry.test/builder@sha256:1',
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: stop.signal,
    grow: () => Promise.resolve(),
    runStreamed,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  await waitFor(() => {
    expect(ociFetch.readStalledPIDs()).toHaveLength(1);
  });

  const [pid] = ociFetch.readStalledPIDs();

  invariant(pid !== undefined);

  stop.abort(new Error('the build was cancelled'));

  const failure = await writing.then(
    () => null,
    (error: unknown) => error,
  );

  expect(failure).toStrictEqual(new Error('the build was cancelled'));
  expect(() => process.kill(pid, 0)).toThrow();
});

test('it ends an export that sends nothing for its idle limit on the given timer', async () => {
  const ctx = await setupTest();

  const ociFetch = createStubOciFetch({
    directory: ctx.directoryPath,
    images: [
      {
        ref: 'registry.test/builder@sha256:1',
        digest: 'sha256:1',
        exportTar: createFilesTar(ctx.directoryPath, { dockerd: 'builder\n' }),
        export: 'stall',
      },
    ],
  });

  updateEnv('PATH', ociFetch.path);

  const timers = createFakeClock();

  const writing = writeOciTar({
    run: runCommand,
    ref: 'registry.test/builder@sha256:1',
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    grow: () => Promise.resolve(),
    runStreamed,
    startTar: createTarStarter(Bun.spawn),
    countTreeBytes,
    startTimer: timers.schedule,
  });

  await waitFor(() => {
    expect(ociFetch.readStalledPIDs()).toHaveLength(1);
  });

  fireNextTimer(timers);

  expect(writing).rejects.toThrowWithMessage(
    Error,
    'oci-fetch export registry.test/builder@sha256:1 sent nothing in 120 s',
  );
});

test('it refuses a tree of more entries than the file cap', async () => {
  const ctx = await setupTest();

  const ociFetch = createStubOciFetch({
    directory: ctx.directoryPath,
    images: [
      {
        ref: 'registry.test/builder@sha256:1',
        digest: 'sha256:1',
        exportTar: createFilesTar(ctx.directoryPath, { one: '1\n', two: '2\n', three: '3\n' }),
      },
    ],
  });

  updateEnv('PATH', ociFetch.path);

  const failure = await writeOciTar({
    run: runCommand,
    ref: 'registry.test/builder@sha256:1',
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 2 },
    signal: new AbortController().signal,
    grow: () => Promise.resolve(),
    runStreamed,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  }).catch((error_: unknown) => error_);

  expect(failure).toStrictEqual(new ImageLimitError('files', 2));
});
