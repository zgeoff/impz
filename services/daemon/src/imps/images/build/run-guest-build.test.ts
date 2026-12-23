import { expect, mock, onTestFinished, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listLocalEntries } from '@impz/local-tar';
import { runCommand } from '@impz/process-bun';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { readNextDelayMs } from '@impz/shared/test-utils/read-next-delay-ms';
import { buildStubGuest } from '@impz/testing/stand-in/images/build-stub-guest';
import {
  STUB_BUILDER_CONTAINER,
  buildStubImageBuilder,
} from '@impz/testing/stand-in/images/build-stub-image-builder';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import { countTreeBytes } from '../../../vm/storage/count-tree-bytes';
import { createGuestExec } from '../builders/guest-exec';
import { PIN_INSPECT_FORMAT } from '../pull/pick-repo-digest';
import { createTarStarter } from '../rootfs/create-tar-starter';
import { DockerBuildError } from './docker-build-error';
import { ImageLimitError } from './image-limit-error';
import { loadGuestImage, runGuestBuild, writeGuestTar } from './run-guest-build';
import { writeContextTar } from './write-context-tar';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'imp-guest-build-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  return { directoryPath: directory, tarPath: join(directory, 'root.tar') };
}

test('#writeGuestTar writes the builder export to the staged tar', async () => {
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
    exec: createGuestExec(builder.guest.open),
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(Bun.file(ctx.tarPath).size).toBe(exported.byteLength);
});

test('#writeGuestTar gives the image config the builder inspected', async () => {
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
    exec: createGuestExec(builder.guest.open),
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(image.config).toStrictEqual({ Cmd: ['sh'], Env: ['A=1'] });
});

test('#writeGuestTar gives a build digest of 64 hex characters', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));
  writeFileSync(join(ctx.directoryPath, 'tree', 'hello'), 'hi\n');

  const builder = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const image = await writeGuestTar({
    run: runCommand,
    exec: createGuestExec(builder.guest.open),
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(image.digest).toMatch(/^imp-build-[0-9a-f]{64}$/v);
});

test('#writeGuestTar gives the same digest for the same config and export', async () => {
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
    exec: createGuestExec(builder.guest.open),
    tarPath: ctx.tarPath,
    limits,
    signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  const second = await writeGuestTar({
    run: runCommand,
    exec: createGuestExec(builder.guest.open),
    tarPath: join(ctx.directoryPath, 'again.tar'),
    limits,
    signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(second.digest).toBe(first.digest);
});

test('#writeGuestTar gives another digest for another config of the same export', async () => {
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
    exec: createGuestExec(shell.guest.open),
    tarPath: ctx.tarPath,
    limits,
    signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  const second = await writeGuestTar({
    run: runCommand,
    exec: createGuestExec(bash.guest.open),
    tarPath: join(ctx.directoryPath, 'again.tar'),
    limits,
    signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(second.digest).not.toBe(first.digest);
});

test('#writeGuestTar gives another digest for another export of the same config', async () => {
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
    exec: createGuestExec(hello.guest.open),
    tarPath: ctx.tarPath,
    limits,
    signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  const second = await writeGuestTar({
    run: runCommand,
    exec: createGuestExec(bye.guest.open),
    tarPath: join(ctx.directoryPath, 'again.tar'),
    limits,
    signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  expect(second.digest).not.toBe(first.digest);
});

test('#writeGuestTar inspects, creates and exports the built image in the builder', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));

  const builder = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  await writeGuestTar({
    run: runCommand,
    exec: createGuestExec(builder.guest.open),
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

test("#writeGuestTar lists through the given tar starter with tar's listing flags", async () => {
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
    exec: createGuestExec(builder.guest.open),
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

test('#writeGuestTar holds disk ahead of the export in 256 MiB steps', async () => {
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
    exec: createGuestExec(builder.guest.open),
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

test('#writeGuestTar grows the hold with the written bytes that the given tree counter reads', async () => {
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
    exec: createGuestExec(builder.guest.open),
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

test('#writeGuestTar refuses an export past the byte cap', async () => {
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

  const failure = await writeGuestTar({
    run: runCommand,
    exec: createGuestExec(builder.guest.open),
    tarPath: ctx.tarPath,
    limits: { maxBytes: 2 * 65_536, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  }).catch((error_: unknown) => error_);

  expect(failure).toStrictEqual(new ImageLimitError('bytes', 2 * 65_536));
});

test('#writeGuestTar ends the export exec at the byte cap', async () => {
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
    exec: createGuestExec(builder.guest.open),
    tarPath: ctx.tarPath,
    limits: { maxBytes: 2 * 65_536, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  await expect(writing).rejects.toBeInstanceOf(ImageLimitError);

  expect(builder.guest.runs.at(-1)?.closed).toBeTrue();
});

test('#writeGuestTar refuses an export of more entries than the file cap', async () => {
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

  const failure = await writeGuestTar({
    run: runCommand,
    exec: createGuestExec(builder.guest.open),
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 10 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  }).catch((error_: unknown) => error_);

  expect(failure).toStrictEqual(new ImageLimitError('files', 10));
});

test('#writeGuestTar counts a sparse file at its full size against the cap', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'tree'));

  Bun.spawnSync(['truncate', '-s', '16M', join(ctx.directoryPath, 'tree', 'holes')]);

  const builder = buildStubImageBuilder({
    exported: [
      Bun.spawnSync(['tar', '-S', '-C', join(ctx.directoryPath, 'tree'), '-c', '.']).stdout,
    ],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const failure = await writeGuestTar({
    run: runCommand,
    exec: createGuestExec(builder.guest.open),
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 2, maxFiles: 1000 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  }).catch((error_: unknown) => error_);

  expect(failure).toStrictEqual(new ImageLimitError('bytes', 1024 ** 2));
});

test('#writeGuestTar counts a block for each small file against the cap', async () => {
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

  const failure = await writeGuestTar({
    run: runCommand,
    exec: createGuestExec(builder.guest.open),
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 2, maxFiles: 1000 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  }).catch((error_: unknown) => error_);

  expect(failure).toStrictEqual(new ImageLimitError('bytes', 1024 ** 2));
});

test('#writeGuestTar counts the directories that a member lies in as entries', async () => {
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

  const failure = await writeGuestTar({
    run: runCommand,
    exec: createGuestExec(builder.guest.open),
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 3 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  }).catch((error_: unknown) => error_);

  expect(failure).toStrictEqual(new ImageLimitError('files', 3));
});

test('#writeGuestTar counts the directories that a member lies in as blocks', async () => {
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

  const failure = await writeGuestTar({
    run: runCommand,
    exec: createGuestExec(builder.guest.open),
    tarPath: ctx.tarPath,
    limits: { maxBytes: 64 * 1024, maxFiles: 1000 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  }).catch((error_: unknown) => error_);

  expect(failure).toStrictEqual(new ImageLimitError('bytes', 64 * 1024));
});

test('#writeGuestTar ends an export that stalls past a limit', async () => {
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
    exec: createGuestExec(builder.guest.open),
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 1 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  });

  await expect(writing).rejects.toThrowWithMessage(
    ImageLimitError,
    "the built image's filesystem is over 1 files (IMP_BUILD_IMAGE_MAX_FILES)",
  );

  expect(builder.guest.runs.at(-1)?.closed).toBeTrue();
});

test('#writeGuestTar ends an export that sends nothing for its idle limit', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    isExportStalled: true,
  });

  const timers = createFakeClock();

  const writing = writeGuestTar({
    run: runCommand,
    exec: createGuestExec(builder.guest.open),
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

test("#writeGuestTar refuses a builder's config that is not one JSON object", async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    config: '["not", "a", "config"]\n',
  });

  const writing = writeGuestTar({
    run: runCommand,
    exec: createGuestExec(builder.guest.open),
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

test('#writeGuestTar fails when the inspect in the builder exits non-zero', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    failures: { config: 'No such image: imp-build:latest' },
  });

  const failure = await writeGuestTar({
    run: runCommand,
    exec: createGuestExec(builder.guest.open),
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  }).catch((error_: unknown) => error_);

  expect(failure).toStrictEqual(
    new Error('docker image inspect in the builder: No such image: imp-build:latest'),
  );
});

test('#writeGuestTar fails when the create in the builder exits non-zero', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    failures: { create: 'no space left on device' },
  });

  const failure = await writeGuestTar({
    run: runCommand,
    exec: createGuestExec(builder.guest.open),
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  }).catch((error_: unknown) => error_);

  expect(failure).toStrictEqual(new Error('docker create in the builder: no space left on device'));
});

test('#writeGuestTar fails when the export in the builder exits non-zero', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    failures: { export: 'container gone' },
  });

  const failure = await writeGuestTar({
    run: runCommand,
    exec: createGuestExec(builder.guest.open),
    tarPath: ctx.tarPath,
    limits: { maxBytes: 1024 ** 3, maxFiles: 100 },
    signal: new AbortController().signal,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
  }).catch((error_: unknown) => error_);

  expect(failure).toStrictEqual(new Error('docker export in the builder: container gone'));
});

test('#runGuestBuild sends the context to the build as its stdin', async () => {
  const ctx = await setupTest();

  const stdin = Promise.withResolvers<string>();

  const guest = buildStubGuest(async (run) => {
    const bytes = await run.readStdin();

    stdin.resolve(new TextDecoder().decode(bytes));

    return {};
  });

  writeFileSync(join(ctx.directoryPath, 'context.tar'), 'the context');

  await runGuestBuild(createGuestExec(guest.open), {
    tarPath: join(ctx.directoryPath, 'context.tar'),
    dockerfile: 'sub/Dockerfile',
    signal: new AbortController().signal,
  });

  await expect(stdin.promise).resolves.toBe('the context');
});

test('#runGuestBuild sends each line of the plain progress and its step to the output', async () => {
  const ctx = await setupTest();

  const lines: string[] = [];
  const steps: string[] = [];

  const guest = buildStubGuest(() => ({
    stderr: '#4 [2/2] RUN make all\n#4 0.301 cc -o widget main.c\n#4 DONE 0.5s\n',
  }));

  writeFileSync(join(ctx.directoryPath, 'context.tar'), 'the context');

  await runGuestBuild(createGuestExec(guest.open), {
    tarPath: join(ctx.directoryPath, 'context.tar'),
    dockerfile: 'Dockerfile',
    signal: new AbortController().signal,
    output: {
      emitLog: (line) => {
        lines.push(line);
      },
      setStep: (step) => {
        steps.push(step);
      },
    },
  });

  expect(lines).toStrictEqual([
    '#4 [2/2] RUN make all',
    '#4 0.301 cc -o widget main.c',
    '#4 DONE 0.5s',
  ]);

  expect(steps).toStrictEqual(['[2/2] RUN make all']);
});

test('#runGuestBuild builds with the pinned frontend, the builder tag and the Dockerfile', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({}));
  const context = join(ctx.directoryPath, 'context');

  mkdirSync(join(context, 'sub'), { recursive: true });
  writeFileSync(join(context, 'sub', 'Dockerfile'), 'FROM scratch\n');

  const entries = await listLocalEntries(context);

  await writeContextTar(entries, join(ctx.directoryPath, 'context.tar'));

  await runGuestBuild(createGuestExec(guest.open), {
    tarPath: join(ctx.directoryPath, 'context.tar'),
    dockerfile: 'sub/Dockerfile',
    signal: new AbortController().signal,
  });

  expect(guest.runs.map((run) => run.argv)).toStrictEqual([
    [
      'docker',
      'build',
      '--progress=plain',
      '--build-arg',
      'BUILDKIT_SYNTAX=mirror.gcr.io/docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183',
      '--tag',
      'imp-build:latest',
      '--file',
      'sub/Dockerfile',
      '-',
    ],
  ]);
});

test('#runGuestBuild fails a build with the last 8000 characters of its log', async () => {
  const ctx = await setupTest();

  const guest = buildStubGuest(() => ({
    code: 1,
    stderr: `${'early '.repeat(2000)}\n#5 ERROR: process "/bin/sh -c false"`,
  }));

  writeFileSync(join(ctx.directoryPath, 'context.tar'), 'the context');

  await expect(
    runGuestBuild(createGuestExec(guest.open), {
      tarPath: join(ctx.directoryPath, 'context.tar'),
      dockerfile: 'Dockerfile',
      signal: new AbortController().signal,
    }),
  ).rejects.toThrowWithMessage(
    DockerBuildError,
    /^docker build failed:\n[a-z ]{7963}\n#5 ERROR: process "\/bin\/sh -c false"$/v,
  );
});

test('#loadGuestImage pulls the ref for the platform, tags it and gives its registry digest', async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const digest = await loadGuestImage(createGuestExec(builder.guest.open), {
    ref: 'busybox:1.37',
    platform: 'linux/amd64',
    signal: new AbortController().signal,
  });

  expect(digest).toBe(`busybox@sha256:${'b'.repeat(64)}`);

  expect(builder.guest.runs.map((run) => run.argv.join(' '))).toStrictEqual([
    'docker pull --quiet --platform linux/amd64 busybox:1.37',
    `docker image inspect --format ${PIN_INSPECT_FORMAT} busybox:1.37`,
    'docker tag busybox:1.37 imp-build:latest',
  ]);
});

test('#loadGuestImage refuses a ref whose pull in the builder fails as BAD_REQUEST', async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => ({ code: 1, stderr: 'manifest unknown\n' }),
  });

  await expect(
    loadGuestImage(createGuestExec(builder.guest.open), {
      ref: 'busybox:9',
      platform: 'linux/amd64',
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'the pull of busybox:9 in the builder failed: manifest unknown',
  });
});

test('#loadGuestImage keeps the last 4000 characters of a long pull failure', async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => ({ code: 1, stderr: `${'x'.repeat(5000)}denied\n` }),
  });

  await expect(
    loadGuestImage(createGuestExec(builder.guest.open), {
      ref: 'busybox:9',
      platform: 'linux/amd64',
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: `the pull of busybox:9 in the builder failed: ${'x'.repeat(3994)}denied`,
  });
});

test("#loadGuestImage refuses a ref the registry denies to the builder's engine", async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => ({
      code: 1,
      stderr:
        'Error response from daemon: pull access denied for private/x, repository does not exist or may require docker login\n',
    }),
  });

  await expect(
    loadGuestImage(createGuestExec(builder.guest.open), {
      ref: 'private/x:1',
      platform: 'linux/amd64',
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message:
      'the pull of private/x:1 in the builder failed: Error response from daemon: pull access denied for private/x, repository does not exist or may require docker login',
  });
});

test("#loadGuestImage refuses a ref whose registry the builder's engine cannot reach", async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => ({
      code: 1,
      stderr:
        'Error response from daemon: Get "https://localhost:5320/v2/": dial tcp 127.0.0.1:5320: connect: connection refused\n',
    }),
  });

  await expect(
    loadGuestImage(createGuestExec(builder.guest.open), {
      ref: 'localhost:5320/x:1',
      platform: 'linux/amd64',
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message:
      'the pull of localhost:5320/x:1 in the builder failed: Error response from daemon: Get "https://localhost:5320/v2/": dial tcp 127.0.0.1:5320: connect: connection refused',
  });
});

test('#loadGuestImage fails when the inspect after the pull exits non-zero', async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    failures: { pin: 'No such image: busybox:1.37' },
  });

  await expect(
    loadGuestImage(createGuestExec(builder.guest.open), {
      ref: 'busybox:1.37',
      platform: 'linux/amd64',
      signal: new AbortController().signal,
    }),
  ).rejects.toThrowWithMessage(
    Error,
    'docker image inspect busybox:1.37 failed after its pull in the builder',
  );
});

test('#loadGuestImage refuses an image the builder pulled for another platform', async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    architecture: 'aarch64',
  });

  await expect(
    loadGuestImage(createGuestExec(builder.guest.open), {
      ref: 'busybox:1.37',
      platform: 'linux/amd64',
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'busybox:1.37 is for linux/arm64, and the builder builds for linux/amd64',
  });
});

test('#loadGuestImage fails when the tag in the builder exits non-zero', async () => {
  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    failures: { tag: 'no space left on device' },
  });

  await expect(
    loadGuestImage(createGuestExec(builder.guest.open), {
      ref: 'busybox:1.37',
      platform: 'linux/amd64',
      signal: new AbortController().signal,
    }),
  ).rejects.toThrowWithMessage(Error, 'docker tag in the builder: no space left on device');
});
