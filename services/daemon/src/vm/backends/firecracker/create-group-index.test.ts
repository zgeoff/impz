import { expect, onTestFinished, test } from 'bun:test';
import { linkSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { buildImpsDir } from '../../storage/build-imp-paths';
import { createGroupIndex } from './create-group-index';
import { writeGroupRecord } from './group-record';
import type { GroupRecord } from './group-record';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-index-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const writeGroup = (impId: string, vmId: string) => {
    const paths = buildTestVmPaths(directory, impId);

    mkdirSync(paths.runDir, { recursive: true });

    const record: GroupRecord = {
      impId,
      vmId,
      jailUid: null,
      vmm: { pid: 100, startTicks: 5 },
      jailer: null,
      pageHandler: null,
      apiSocket: paths.apiSocket,
    };

    writeGroupRecord(paths, record);

    return { paths, record };
  };

  return { directory, writeGroup };
}

test('#read finds a record that an earlier impd run wrote, by the ID of its VM', () => {
  const ctx = setupTest();
  const first = ctx.writeGroup('imp1', 'v_one');
  const second = ctx.writeGroup('imp2', 'v_two');
  const index = createGroupIndex(ctx.directory);

  expect(index.read('v_two')).toStrictEqual(second.record);
  expect(index.read('v_one')).toStrictEqual(first.record);
});

test('#read finds no record for an ID that no imp holds', () => {
  const ctx = setupTest();

  ctx.writeGroup('imp1', 'v_one');

  expect(createGroupIndex(ctx.directory).read('v_other')).toBeNull();
});

test('#read finds no record when the index has no data directory', () => {
  const ctx = setupTest();

  ctx.writeGroup('imp1', 'v_one');

  expect(createGroupIndex(null).read('v_one')).toBeNull();
});

test('#read skips a record that names another imp than the one whose directory holds it', () => {
  const ctx = setupTest();
  const paths = buildTestVmPaths(ctx.directory, 'imp1');

  mkdirSync(paths.runDir, { recursive: true });

  writeGroupRecord(paths, {
    impId: 'imp2',
    vmId: 'v_copied',
    jailUid: null,
    vmm: null,
    jailer: null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
  });

  expect(createGroupIndex(ctx.directory).read('v_copied')).toBeNull();
});

test('#read skips a record file that a hard link also names', () => {
  const ctx = setupTest();
  const group = ctx.writeGroup('imp1', 'v_one');

  linkSync(group.paths.groupFile, join(group.paths.runDir, 'planted'));

  expect(createGroupIndex(ctx.directory).read('v_one')).toBeNull();
});

test('#read forgets a record that left the disk once a miss reads the directories again', () => {
  const ctx = setupTest();
  const group = ctx.writeGroup('imp1', 'v_one');
  const index = createGroupIndex(ctx.directory);

  index.read('v_one');

  rmSync(group.paths.groupFile);

  index.read('v_other');

  expect(index.read('v_one')).toBeNull();
});

test('#read keeps a held record, whose imp has no directory, when a miss reads the directories again', () => {
  const ctx = setupTest();
  const group = ctx.writeGroup('imp1', 'v_ghost');
  const index = createGroupIndex(ctx.directory);

  rmSync(join(buildImpsDir(ctx.directory), 'imp1'), { recursive: true, force: true });

  index.hold(group.paths, group.record);
  index.read('v_gone');

  expect(index.read('v_ghost')).toStrictEqual(group.record);
});

test('#remove drops a held record from the index', () => {
  const ctx = setupTest();
  const group = ctx.writeGroup('imp1', 'v_ghost');
  const index = createGroupIndex(ctx.directory);

  rmSync(join(buildImpsDir(ctx.directory), 'imp1'), { recursive: true, force: true });

  index.hold(group.paths, group.record);
  index.remove(group.paths);

  expect(index.read('v_ghost')).toBeNull();
});

test('#write replaces the record of the same imp and files', () => {
  const ctx = setupTest();
  const group = ctx.writeGroup('imp1', 'v_one');
  const index = createGroupIndex(ctx.directory);

  index.write(group.paths, group.record);
  index.write(group.paths, { ...group.record, vmId: 'v_two' });

  expect(index.read('v_one')).toBeNull();
  expect(index.read('v_two')).toStrictEqual({ ...group.record, vmId: 'v_two' });
});

test('#remove drops the record from the disk and the index', () => {
  const ctx = setupTest();
  const group = ctx.writeGroup('imp1', 'v_one');
  const index = createGroupIndex(ctx.directory);

  index.write(group.paths, group.record);
  index.remove(group.paths);

  expect(index.read('v_one')).toBeNull();
});

test('it preserves a replacement when the earlier operation finishes its undo', () => {
  const ctx = setupTest();
  const initial = ctx.writeGroup('reed', 'v_old');
  const stale = createGroupIndex(ctx.directory);
  const original = stale.read('v_old');
  const current = ctx.writeGroup('reed', 'v_next');

  stale.remove(initial.paths, initial.record);

  expect([original, createGroupIndex(ctx.directory).read('v_next')]).toStrictEqual([
    initial.record,
    current.record,
  ]);
});

test("#listTemporaryIDs lists the sighted processes on an imp's socket and leaves out the others", () => {
  const ctx = setupTest();
  const index = createGroupIndex(ctx.directory);
  const reed = buildTestVmPaths(ctx.directory, 'reed');
  const apiSocket = reed.apiSocket;

  index.replaceSightings(
    new Map([
      ['process:reed:70:31', { pid: 70, startTicks: 31, apiSocket }],
      ['process:reed:71:35', { pid: 71, startTicks: 35, apiSocket }],
      ['process:elm:72:41', { pid: 72, startTicks: 41, apiSocket: '/elm.sock' }],
    ]),
  );

  expect(index.listTemporaryIDs(reed)).toStrictEqual(['process:reed:70:31', 'process:reed:71:35']);
});
