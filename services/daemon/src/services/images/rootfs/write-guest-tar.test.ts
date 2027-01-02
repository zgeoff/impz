import { expect, mock, onTestFinished, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { readNextDelayMs } from '@impz/shared/test-utils/read-next-delay-ms';
import {
  STUB_BUILDER_CONTAINER,
  buildStubImageBuilder,
} from '@impz/testing/stand-in/images/build-stub-image-builder';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { isRefused } from '../../../core/tables/refused';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import { countTreeBytes } from '../../../vm/storage/count-tree-bytes';
import { buildLimitRefusal } from './build-limit-refusal';
import { createTarStarter } from './create-tar-starter';
import { writeGuestTar } from './write-guest-tar';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'imp-guest-build-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  return { directoryPath: directory, tarPath: join(directory, 'root.tar') };
}

test('it writes the builder export to the staged tar', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree', 'etc'), { recursive: true });
  writeFileSync(join(ctx.directoryPath, 'tree', 'etc', 'hello'), 'hi\n'.repeat(100_000));

  const exported = Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout;

  const builder = buildStubImageBuilder({
    exported: [exported],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(Bun.file(ctx.tarPath).size).toBe(exported.byteLength);
});

test('it gives the image config the builder inspected', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));
  writeFileSync(join(ctx.directoryPath, 'tree', 'hello'), 'hi\n');

  const builder = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    config: '{"Cmd":["sh"],"Env":["A=1"]}\n',
  });

  const image = await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(image).toStrictEqual({
    digest: expect.stringMatching(/^imp-build-[0-9a-f]{64}$/v),
    config: { Cmd: ['sh'], Env: ['A=1'] },
    usage: {
      bytes: 8192,
      allocatedBytes: 8192,
      inodes: 2,
      etc: 'missing',
      etcImp: 'missing',
      imageConfig: 'missing',
      implicitDirectories: [],
      linkFixes: [],
      attributeFixes: [],
    },
  });
});

test('it gives a build digest of 64 hex characters', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));
  writeFileSync(join(ctx.directoryPath, 'tree', 'hello'), 'hi\n');

  const builder = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const image = await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(image).toStrictEqual({
    digest: expect.stringMatching(/^imp-build-[0-9a-f]{64}$/v),
    config: { Cmd: ['/bin/sh'], Env: ['PATH=/bin'] },
    usage: {
      bytes: 8192,
      allocatedBytes: 8192,
      inodes: 2,
      etc: 'missing',
      etcImp: 'missing',
      imageConfig: 'missing',
      implicitDirectories: [],
      linkFixes: [],
      attributeFixes: [],
    },
  });
});

test('it gives the same digest for the same config and export', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));
  writeFileSync(join(ctx.directoryPath, 'tree', 'hello'), 'hi\n');
  mkdirSync(join(ctx.directoryPath, 'again'));

  const builder = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const limits = { maxBytes: 1024 ** 3, maxFiles: 100 };

  const signal = new AbortController().signal;

  const first = await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits,
    signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  const second = await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: join(ctx.directoryPath, 'again.tar'),
    limits,
    signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  invariant(!isRefused(first) && !isRefused(second), 'Both exports are under the limits.');

  expect(second.digest).toBe(first.digest);
});

test('it gives another digest for another config of the same export', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));
  writeFileSync(join(ctx.directoryPath, 'tree', 'hello'), 'hi\n');
  mkdirSync(join(ctx.directoryPath, 'again'));

  const tar = Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout;

  const shell = buildStubImageBuilder({
    exported: [tar],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    config: '{"Cmd":["sh"]}\n',
  });

  const bash = buildStubImageBuilder({
    exported: [tar],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    config: '{"Cmd":["bash"]}\n',
  });

  const limits = { maxBytes: 1024 ** 3, maxFiles: 100 };

  const signal = new AbortController().signal;

  const first = await writeGuestTar({
    run: runCommand,
    exec: shell.exec,
    tarPath: ctx.tarPath,
    limits,
    signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  const second = await writeGuestTar({
    run: runCommand,
    exec: bash.exec,
    tarPath: join(ctx.directoryPath, 'again.tar'),
    limits,
    signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  invariant(!isRefused(first) && !isRefused(second), 'Both exports are under the limits.');

  expect(second.digest).not.toBe(first.digest);
});

test('it gives another digest for another export of the same config', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));
  writeFileSync(join(ctx.directoryPath, 'tree', 'hello'), 'hi\n');
  mkdirSync(join(ctx.directoryPath, 'other'));
  writeFileSync(join(ctx.directoryPath, 'other', 'hello'), 'bye\n');
  mkdirSync(join(ctx.directoryPath, 'again'));

  const hello = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const bye = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'other'), '-c', '.']).stdout],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const limits = { maxBytes: 1024 ** 3, maxFiles: 100 };

  const signal = new AbortController().signal;

  const first = await writeGuestTar({
    run: runCommand,
    exec: hello.exec,
    tarPath: ctx.tarPath,
    limits,
    signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  const second = await writeGuestTar({
    run: runCommand,
    exec: bye.exec,
    tarPath: join(ctx.directoryPath, 'again.tar'),
    limits,
    signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  invariant(!isRefused(first) && !isRefused(second), 'Both exports are under the limits.');

  expect(second.digest).not.toBe(first.digest);
});

test('it inspects, creates and exports the built image in the builder', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));

  const builder = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(builder.guest.runs.map((run) => run.argv.join(' '))).toStrictEqual([
    'docker image inspect --format {{json .Config}} imp-build:latest',
    'docker create imp-build:latest /bin/true',
    `docker export ${STUB_BUILDER_CONTAINER}`,
  ]);
});

test("it lists through the given tar starter with tar's listing flags", async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));
  writeFileSync(join(ctx.directoryPath, 'tree', 'hello'), 'hi\n');

  const builder = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const startTar = mock(createTarStarter(Bun.spawn));

  await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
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

test('it holds disk ahead of the export in 256 MiB steps', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));
  writeFileSync(join(ctx.directoryPath, 'tree', 'hello'), 'hi\n');

  const holds: number[] = [];

  const builder = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    grow: (totalBytes) => {
      holds.push(totalBytes);

      return Promise.resolve();
    },
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(holds).toStrictEqual([256 * 1024 ** 2]);
});

test('it grows the hold with the written bytes that the given tree counter reads', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));
  writeFileSync(join(ctx.directoryPath, 'tree', 'hello'), 'hi\n');

  const grows: number[][] = [];

  const builder = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    grow: (totalBytes, writtenBytes) => {
      grows.push([totalBytes, writtenBytes]);

      return Promise.resolve();
    },
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes: () => Promise.resolve(4096),
  });

  expect(grows).toStrictEqual([[256 * 1024 ** 2, 4096]]);
});

test('it refuses an export past the byte cap', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));
  writeFileSync(join(ctx.directoryPath, 'tree', 'big'), 'x'.repeat(4 * 64 * 1024));

  const tar = Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout;

  const builder = buildStubImageBuilder({
    exported: Array.from({ length: Math.ceil(tar.byteLength / 65_536) }, (_, index) =>
      tar.subarray(index * 65_536, (index + 1) * 65_536),
    ),
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const answer = await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 2 * 65_536, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(answer).toStrictEqual(buildLimitRefusal('bytes', 2 * 65_536));
});

test('it ends the export exec at the byte cap', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));
  writeFileSync(join(ctx.directoryPath, 'tree', 'big'), 'x'.repeat(4 * 64 * 1024));

  const tar = Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout;

  const builder = buildStubImageBuilder({
    exported: Array.from({ length: Math.ceil(tar.byteLength / 65_536) }, (_, index) =>
      tar.subarray(index * 65_536, (index + 1) * 65_536),
    ),
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const writing = writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 2 * 65_536, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  await expect(writing).resolves.toStrictEqual(buildLimitRefusal('bytes', 2 * 65_536));

  expect(builder.guest.runs.at(-1)?.closed).toBeTrue();
});

test('it refuses an export of more entries than the file cap', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));

  await Promise.all(
    Array.from({ length: 50 }, (_, index) =>
      Bun.write(join(ctx.directoryPath, 'tree', `f${String(index)}`), ''),
    ),
  );

  const builder = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const answer = await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 10 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(answer).toStrictEqual(buildLimitRefusal('files', 10));
});

test('it counts a sparse file at its full size against the cap', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));

  Bun.spawnSync(['truncate', '-s', '16M', join(ctx.directoryPath, 'tree', 'holes')]);

  const builder = buildStubImageBuilder({
    exported: [
      Bun.spawnSync(['tar', '-S', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout,
    ],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const answer = await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 2, maxFiles: 1000 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(answer).toStrictEqual(buildLimitRefusal('bytes', 1024 ** 2));
});

test('it counts a block for each small file against the cap', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));

  await Promise.all(
    Array.from({ length: 300 }, (_, index) =>
      Bun.write(join(ctx.directoryPath, 'tree', `f${String(index)}`), 'x'),
    ),
  );

  const builder = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const answer = await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 2, maxFiles: 1000 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(answer).toStrictEqual(buildLimitRefusal('bytes', 1024 ** 2));
});

test('it counts the directories that a member lies in as entries', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'deep', 'a', 'b', 'c'), { recursive: true });
  writeFileSync(join(ctx.directoryPath, 'deep', 'a', 'b', 'c', 'f'), 'x');

  const builder = buildStubImageBuilder({
    exported: [
      Bun.spawnSync([
        'tar',
        '-C',
        join(ctx.directoryPath, 'deep'),
        '--no-recursion',
        '-c',
        'a/b/c/f',
      ]).stdout,
    ],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const answer = await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 3 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(answer).toStrictEqual(buildLimitRefusal('files', 3));
});

test('it counts the directories that a member lies in as blocks', async () => {
  const ctx = await setupTest();

  const parents = Array.from({ length: 80 }, (_, index) => `d${String(index)}`).join('/');

  mkdirSync(join(ctx.directoryPath, 'deep', parents), { recursive: true });
  writeFileSync(join(ctx.directoryPath, 'deep', parents, 'f'), 'x');

  const builder = buildStubImageBuilder({
    exported: [
      Bun.spawnSync([
        'tar',
        '-C',
        join(ctx.directoryPath, 'deep'),
        '--no-recursion',
        '-c',
        `${parents}/f`,
      ]).stdout,
    ],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const answer = await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 64 * 1024, maxFiles: 1000 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(answer).toStrictEqual(buildLimitRefusal('bytes', 64 * 1024));
});

test('it ends an export that stalls past a limit', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));
  writeFileSync(join(ctx.directoryPath, 'tree', 'one'), '1');
  writeFileSync(join(ctx.directoryPath, 'tree', 'two'), '2');

  const builder = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    isExportStalled: true,
  });

  const writing = writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 1 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  await expect(writing).resolves.toStrictEqual({
    kind: 'refused',
    code: 'BAD_REQUEST',
    message: "the built image's filesystem is over 1 files (IMP_BUILD_IMAGE_MAX_FILES)",
  });

  expect(builder.guest.runs.at(-1)?.closed).toBeTrue();
});

test('it ends an export that sends nothing for its idle limit', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    isExportStalled: true,
  });

  const timers = createFakeClock();

  const writing = writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 1000 },
    signal: new AbortController().signal,
    grow: () => Promise.resolve(),
    startTimer: timers.schedule,
    startTar: createTarStarter(Bun.spawn),
    countTreeBytes,
  });

  await waitFor(() => {
    expect(timers.countPending()).toBe(1);
    expect(readNextDelayMs(timers)).toBe(120_000);
  });

  fireNextTimer(timers);

  await expect(writing).rejects.toThrowWithMessage(
    Error,
    'docker export in the builder sent nothing in 120 s',
  );

  expect(builder.guest.runs.at(-1)?.closed).toBeTrue();
});

test("it refuses a builder's config that is not one JSON object", async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    config: '["not", "a", "config"]\n',
  });

  const writing = writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  await expect(writing).rejects.toThrowWithMessage(Error, /expected record/v);

  expect(builder.guest.runs).toHaveLength(1);
});

test('it fails when the inspect in the builder exits non-zero', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    failures: { config: 'No such image: imp-build:latest' },
  });

  const answer = await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  }).catch((error_: unknown) => error_);

  expect(answer).toStrictEqual(
    new Error('docker image inspect in the builder: No such image: imp-build:latest'),
  );
});

test('it fails when the create in the builder exits non-zero', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    failures: { create: 'no space left on device' },
  });

  const answer = await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  }).catch((error_: unknown) => error_);

  expect(answer).toStrictEqual(new Error('docker create in the builder: no space left on device'));
});

test('it fails when the export in the builder exits non-zero', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    failures: { export: 'container gone' },
  });

  const answer = await writeGuestTar({
    run: runCommand,
    exec: builder.exec,
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  }).catch((error_: unknown) => error_);

  expect(answer).toStrictEqual(new Error('docker export in the builder: container gone'));
});
