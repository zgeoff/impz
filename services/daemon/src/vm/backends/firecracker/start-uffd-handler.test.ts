import { expect, onTestFinished, test } from 'bun:test';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubUffdHandler } from '@impz/testing/stand-in/vm/create-stub-uffd-handler';
import { systemClock } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { stopPid } from '../../../platform/process/read-stat-fields';
import { ABSENT_PID } from '../../../test-utils/vm/absent-pid';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { writeStubUffdStats } from '../../../test-utils/vm/write-stub-uffd-stats';
import { probeProcessAlive } from './start-firecracker';
import {
  buildServedFilePath,
  explainUffdFailure,
  readHandlerState,
  readUffdStats,
  requireHandlerBin,
  startUffdHandler,
  stopUffdHandler,
} from './start-uffd-handler';
import type { SpawnUffdHandler } from './start-uffd-handler';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-uffd-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const createImpDir = (impId: string) => {
    const paths = buildTestVmPaths(directory, impId);

    mkdirSync(paths.runDir, { recursive: true });

    return paths;
  };

  return { directoryPath: directory, createImpDir };
}

test('#startUffdHandler starts the handler on the imp socket with the memory file as descriptor 3', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);
  const memFile = join(ctx.directoryPath, 'mem');

  writeFileSync(memFile, 'guest pages');

  const pid = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile,
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(pid);
  });

  expect(handler.readStarts()).toStrictEqual([
    { options: { socket: paths.uffdSocket }, served: 'guest pages' },
  ]);

  expect(readFileSync(paths.uffdPidFile, 'utf8')).toBe(`${String(pid)}\n`);
  expect(readHandlerState(paths)).toStrictEqual({ state: 'alive', pid });
});

test("#startUffdHandler hands the handler a zeroed file of the memory file's blocks as descriptor 5, and removes the last run's", async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);
  const memFile = join(ctx.directoryPath, 'mem');

  writeFileSync(memFile, 'guest pages');
  writeFileSync(paths.uffdTouchedFile, Buffer.from([1, 1, 1]));

  const pid = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile,
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(pid);
  });

  expect([...readFileSync(paths.uffdTouchedFile)]).toStrictEqual([0, 0, 0, 0]);
});

test('#startUffdHandler lets the handler mark the blocks it serves in the file it hands over', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);
  const memFile = join(ctx.directoryPath, 'mem');

  // five 2 MiB blocks
  writeFileSync(memFile, 'guest pages');
  truncateSync(memFile, 10 * 1024 * 1024);

  // the faults that testdata/touched.golden holds, in the Go handler's test
  handler.answerWarm({ touches: [3, 0, 3, 1] });

  const pid = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile,
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(pid);
  });

  expect(readFileSync(paths.uffdTouchedFile)).toStrictEqual(
    readFileSync(
      new URL('../../../../../../host/uffd-handler/testdata/touched.golden', import.meta.url),
    ),
  );
});

test('#startUffdHandler hands a jailed imp handler the jail user', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);
  const memFile = join(ctx.directoryPath, 'mem');

  writeFileSync(memFile, '');

  const pid = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile,
    jail: { uid: 900_001, gid: 900_002 },
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(pid);
  });

  expect(handler.readStarts()).toStrictEqual([
    {
      options: { socket: paths.uffdSocket, uid: '900001', gid: '900002' },
      served: '',
    },
  ]);
});

test('#startUffdHandler refuses a handler that exits before its socket is up, with its log', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath, 'refuse');
  const memFile = join(ctx.directoryPath, 'mem');

  writeFileSync(memFile, '');

  const failure = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile,
    jail: null,
    cgroup: null,
  }).catch((error_: unknown) => error_);

  expect(failure).toBeInstanceOf(Error);

  expect(failure).toHaveProperty(
    'message',
    expect.stringMatching(
      /the page handler did not open its socket \(exit 1\): .*not enough 2 MiB pages/su,
    ),
  );
});

test('#startUffdHandler gives up on a handler with no socket once its clock passes the wait', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handlerBin = join(ctx.directoryPath, 'hanging-handler');
  const memFile = join(ctx.directoryPath, 'mem');
  const reads = { count: 0 };

  // each read of the clock is 2 s later than the one before
  const clock = {
    now: () => {
      reads.count += 1;

      return reads.count * 2000;
    },
  };

  writeFileSync(handlerBin, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  writeFileSync(memFile, '');

  const failure = await startUffdHandler({
    spawn: Bun.spawn,
    clock,
    handlerBin,
    paths,
    memFile,
    jail: null,
    cgroup: null,
  }).catch((error_: unknown) => error_);

  expect(failure).toBeInstanceOf(Error);

  expect(failure).toHaveProperty(
    'message',
    expect.stringMatching(/the page handler did not open its socket \(exit null\)/u),
  );
});

test('#startUffdHandler removes the files a handler of an earlier run left', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);
  const memFile = join(ctx.directoryPath, 'mem');

  writeFileSync(memFile, '');
  writeFileSync(paths.uffdSocket, 'stale');

  const pid = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile,
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(pid);
  });

  expect(readHandlerState(paths)).toStrictEqual({ state: 'alive', pid });
});

test('#startUffdHandler hands the handler zeroed counts as descriptor 4, over the counts of an earlier run', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);
  const memFile = join(ctx.directoryPath, 'mem');

  writeFileSync(memFile, '');
  writeStubUffdStats(paths.uffdStatsFile, { faults: 31, blocks: 12, serveNs: 9_000_000 });

  const pid = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile,
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(pid);
  });

  expect(readlinkSync(`/proc/${String(pid)}/fd/4`)).toBe(paths.uffdStatsFile);
  expect(readUffdStats(paths, readFileSync)).toStrictEqual({ faults: 0, blocks: 0, serveMs: 0 });
});

// the handler's Go tests write the same golden file, so the layout matches on
// both sides
test('#readUffdStats reads the counts the handler wrote, with its serve time in whole milliseconds', () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  copyFileSync(
    new URL('../../../../../../host/uffd-handler/testdata/stats.golden', import.meta.url),
    paths.uffdStatsFile,
  );

  expect(readUffdStats(paths, readFileSync)).toStrictEqual({
    faults: 214,
    blocks: 151,
    serveMs: 388,
  });
});

test('#readHandlerState reads no handler for an imp with no handler pid file', () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  expect(readHandlerState(paths)).toStrictEqual({ state: 'none' });
});

test('#readHandlerState reads a handler whose pid is gone as gone', () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const procRoot = join(ctx.directoryPath, 'proc');

  mkdirSync(procRoot);
  writeFileSync(paths.uffdPidFile, '4242\n');

  expect(readHandlerState(paths, procRoot)).toStrictEqual({ state: 'gone', pid: 4242 });
});

test('#buildServedFilePath reads the memory file a handler serves after its name is gone', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);
  const memFile = join(ctx.directoryPath, 'mem');

  writeFileSync(memFile, 'template pages');

  const pid = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile,
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(pid);
  });

  rmSync(memFile);

  expect(readFileSync(buildServedFilePath(pid), 'utf8')).toBe('template pages');
});

test('#stopUffdHandler stops the handler of an imp', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);
  const memFile = join(ctx.directoryPath, 'mem');

  writeFileSync(memFile, '');

  const pid = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile,
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(pid);
  });

  await stopUffdHandler(paths);

  await waitFor(() => {
    expect(probeProcessAlive(pid, paths.uffdSocket)).toBeFalse();
  });
});

test('#explainUffdFailure names the page handler of an imp whose handler is gone', () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const procRoot = join(ctx.directoryPath, 'proc');

  mkdirSync(procRoot);
  writeFileSync(paths.uffdPidFile, '4242\n');

  expect(explainUffdFailure(paths, procRoot, 'socket closed')).toBe(
    'its page handler exited (socket closed)',
  );
});

test('#explainUffdFailure keeps the reason of an imp with no page handler', () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  expect(explainUffdFailure(paths, '/proc', 'socket closed')).toBe('socket closed');
});

test('#requireHandlerBin refuses a 2M restore with huge pages off', () => {
  expect(() => requireHandlerBin(null)).toThrowWithMessage(
    Error,
    'a 2 MiB snapshot restores only through the page handler, and IMP_HUGE_PAGES is off',
  );
});

test('#requireHandlerBin answers the handler binary it is given', () => {
  expect(requireHandlerBin('/usr/local/bin/uffd-handler')).toBe('/usr/local/bin/uffd-handler');
});

test('#startUffdHandler starts the handler through the spawn it is given', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const memFile = join(ctx.directoryPath, 'mem');
  const calls: string[][] = [];

  writeFileSync(memFile, '');

  // a handler that has already exited, under a pid no process holds
  const spawn: SpawnUffdHandler = (argv) => {
    calls.push(argv);

    return { pid: ABSENT_PID, exitCode: 1, unref: () => {} };
  };

  const failure = await startUffdHandler({
    spawn,
    clock: systemClock,
    handlerBin: '/opt/uffd-handler',
    paths,
    memFile,
    jail: null,
    cgroup: null,
  }).catch((error_: unknown) => error_);

  expect({ failed: failure instanceof Error, calls }).toStrictEqual({
    failed: true,
    calls: [['setsid', '/opt/uffd-handler', '--socket', paths.uffdSocket]],
  });
});
