import { expect, onTestFinished, test } from 'bun:test';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import {
  parseGroupRecord,
  readGroupRecord,
  removeGroupRecord,
  writeGroupRecord,
} from './group-record';
import type { GroupRecord } from './group-record';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-group-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const paths = buildTestVmPaths(directory, 'imp1');

  mkdirSync(paths.runDir, { recursive: true });

  const record: GroupRecord = {
    impId: 'imp1',
    vmId: 'v_one',
    jailUid: 900_001,
    vmm: { pid: 4242, startTicks: 777 },
    jailer: { id: 'imp1' },
    pageHandler: null,
    apiSocket: paths.apiSocket,
  };

  return { paths, record };
}

test('#writeGroupRecord stores a record that #readGroupRecord reads back', () => {
  const ctx = setupTest();

  writeGroupRecord(ctx.paths, ctx.record);

  expect(readGroupRecord(ctx.paths)).toStrictEqual(ctx.record);
});

test('#writeGroupRecord replaces the record and leaves no temporary file', () => {
  const ctx = setupTest();

  writeGroupRecord(ctx.paths, { ...ctx.record, vmm: null });
  writeGroupRecord(ctx.paths, ctx.record);

  expect(readGroupRecord(ctx.paths)?.vmm).toStrictEqual({ pid: 4242, startTicks: 777 });
  expect(readdirSync(ctx.paths.directory).toSorted()).toStrictEqual(['run']);
});

test('#readGroupRecord reads no record from a file that is no record', () => {
  const ctx = setupTest();

  writeFileSync(ctx.paths.groupFile, '{"impId": 3}');

  expect(readGroupRecord(ctx.paths)).toBeNull();
});

test.each([
  ['another imp', { impId: 'imp2' }],
  ['another socket', { apiSocket: '/elsewhere/api.sock' }],
])('#readGroupRecord reads no record that names %s', (_name, change) => {
  const ctx = setupTest();

  writeGroupRecord(ctx.paths, { ...ctx.record, ...change });

  expect(readGroupRecord(ctx.paths)).toBeNull();
});

test('#readGroupRecord reads no record from a file that a hard link also names', () => {
  const ctx = setupTest();

  writeGroupRecord(ctx.paths, ctx.record);
  linkSync(ctx.paths.groupFile, join(ctx.paths.runDir, 'planted'));

  expect(readGroupRecord(ctx.paths)).toBeNull();
});

test('#readGroupRecord reads no record when none exists', () => {
  const ctx = setupTest();

  expect(readGroupRecord(ctx.paths)).toBeNull();
});

test('#parseGroupRecord refuses text that is not JSON', () => {
  expect(parseGroupRecord('not json')).toBeNull();
});

test('#removeGroupRecord removes the record', () => {
  const ctx = setupTest();

  writeGroupRecord(ctx.paths, ctx.record);
  removeGroupRecord(ctx.paths);

  expect(existsSync(ctx.paths.groupFile)).toBeFalse();
});
