import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { adoptGroup } from './adopt-group';
import { createGroupIndex } from './create-group-index';
import { createGroupLaunch } from './create-group-launch';
import { readGroupRecord } from './group-record';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-adopt-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const paths = buildTestVmPaths(directory, 'imp1');
  const procRoot = join(directory, 'proc');

  mkdirSync(paths.runDir, { recursive: true });
  writeFileSync(paths.pidFile, '42\n');

  // a process that an older impd started: the pid file names it, and no record does
  const spawnProcess = (uid: number, startTicks: number) => {
    const processDir = join(procRoot, '42');

    mkdirSync(processDir, { recursive: true });

    // fields 5 to 21 of /proc stat, then the start time as field 22
    const filler = Array.from({ length: 17 }, () => '0').join(' ');

    writeFileSync(
      join(processDir, 'stat'),
      `42 (firecracker) S 1 ${filler} ${String(startTicks)} 0`,
    );

    writeFileSync(join(processDir, 'cmdline'), `firecracker\0--api-sock\0${paths.apiSocket}\0`);
    writeFileSync(join(processDir, 'status'), `Uid:\t${String(uid)}\t${String(uid)}\n`);
    writeFileSync(join(processDir, 'cgroup'), '0::/imps/other\n');
  };

  return { directory, paths, procRoot, spawnProcess };
}

test('#adoptGroup gives a VM that an older impd started a record with a new ID', () => {
  const ctx = setupTest();

  ctx.spawnProcess(900_003, 5150);

  const handle = adoptGroup(
    createGroupIndex(ctx.directory),
    ctx.paths,
    { pid: 42, jailUid: 900_003 },
    ctx.procRoot,
  );

  expect(handle).toStrictEqual({ vmm: 'firecracker', vmId: expect.stringMatching(/^v_/v) });

  expect(readGroupRecord(ctx.paths)).toStrictEqual({
    impId: 'imp1',
    vmId: expect.stringMatching(/^v_/v),
    jailUid: 900_003,
    vmm: { pid: 42, startTicks: 5150 },
    jailer: null,
    pageHandler: null,
    apiSocket: ctx.paths.apiSocket,
  });
});

test('#adoptGroup reuses the ID that the first start wrote when impd starts a second time', () => {
  const ctx = setupTest();

  ctx.spawnProcess(900_003, 5150);

  const first = adoptGroup(
    createGroupIndex(ctx.directory),
    ctx.paths,
    { pid: 42, jailUid: 900_003 },
    ctx.procRoot,
  );

  const second = adoptGroup(
    createGroupIndex(ctx.directory),
    ctx.paths,
    { pid: 42, jailUid: 900_003 },
    ctx.procRoot,
  );

  expect(second).toStrictEqual(first);
});

test('#adoptGroup mints a new ID for a pid that a different process now holds', () => {
  const ctx = setupTest();

  ctx.spawnProcess(900_003, 5150);

  const first = adoptGroup(
    createGroupIndex(ctx.directory),
    ctx.paths,
    { pid: 42, jailUid: 900_003 },
    ctx.procRoot,
  );

  ctx.spawnProcess(900_003, 9999);

  const second = adoptGroup(
    createGroupIndex(ctx.directory),
    ctx.paths,
    { pid: 42, jailUid: 900_003 },
    ctx.procRoot,
  );

  expect(second?.vmId).not.toBe(first?.vmId);
});

test('#adoptGroup adopts no process whose owner the jail uid does not prove', () => {
  const ctx = setupTest();

  ctx.spawnProcess(4242, 5150);

  const handle = adoptGroup(
    createGroupIndex(ctx.directory),
    ctx.paths,
    { pid: 42, jailUid: 900_003 },
    ctx.procRoot,
  );

  expect(handle).toBeNull();
  expect(readGroupRecord(ctx.paths)).toBeNull();
});

test('#adoptGroup adopts no pid that no process holds', () => {
  const ctx = setupTest();

  mkdirSync(ctx.procRoot);

  expect(
    adoptGroup(
      createGroupIndex(ctx.directory),
      ctx.paths,
      { pid: 42, jailUid: 900_003 },
      ctx.procRoot,
    ),
  ).toBeNull();
});

test('#adoptGroup adopts a VM whose imp directory is gone, and leaves no directory behind', () => {
  const ctx = setupTest();

  ctx.spawnProcess(900_003, 5150);

  rmSync(ctx.paths.directory, { recursive: true, force: true });

  const index = createGroupIndex(ctx.directory);
  const handle = adoptGroup(index, ctx.paths, { pid: 42, jailUid: 900_003 }, ctx.procRoot);

  expect({
    vmId: handle === null ? null : index.read(handle.vmId)?.vmId,
    hasDirectory: existsSync(ctx.paths.directory),
  }).toStrictEqual({ vmId: handle?.vmId, hasDirectory: false });

  expect(handle).not.toBeNull();
});

test('it keeps the launch ID after a crash between spawning and recording the process', () => {
  const ctx = setupTest();
  const groups = createGroupIndex(ctx.directory);

  const launch = createGroupLaunch(groups, ctx.paths, {
    vmId: 'v_cut',
    jailUid: 900_003,
    isJailed: true,
  });

  launch.begin();
  ctx.spawnProcess(900_003, 5150);

  const handle = adoptGroup(
    createGroupIndex(ctx.directory),
    ctx.paths,
    { pid: 42, jailUid: 900_003 },
    ctx.procRoot,
  );

  expect([handle, readGroupRecord(ctx.paths)?.vmm]).toStrictEqual([
    launch.handle,
    { pid: 42, startTicks: 5150 },
  ]);
});
