import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { buildImpsDir } from './build-imp-paths';
import { readImpIds, readSocketImpId } from './read-imp-ids';

function setupTest() {
  const dataDir = mkdtempSync(join(tmpdir(), 'imp-ids-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  return { dataDir };
}

test('it returns no IDs when the imps directory does not exist yet', () => {
  const ctx = setupTest();

  expect(readImpIds(ctx.dataDir)).toStrictEqual([]);
});

test('it returns the name of each entry in the imps directory', () => {
  const ctx = setupTest();

  mkdirSync(join(buildImpsDir(ctx.dataDir), 'one'), { recursive: true });
  mkdirSync(join(buildImpsDir(ctx.dataDir), 'two'));

  expect(readImpIds(ctx.dataDir).toSorted()).toStrictEqual(['one', 'two']);
});

test('it throws when the imps path is a file', () => {
  const ctx = setupTest();

  writeFileSync(buildImpsDir(ctx.dataDir), '');

  expect(() => readImpIds(ctx.dataDir)).toThrow();
});

test.each([
  ['the API socket of an imp', buildTestVmPaths('/data', 'dev').apiSocket, 'dev'],
  ['another file of its run directory', buildTestVmPaths('/data', 'dev').vsockSocket, null],
  ['a socket outside the data dir', '/elsewhere/imps/dev/run/api.sock', null],
])('#readSocketImpId reads %s', (_label, socket, expected) => {
  expect(readSocketImpId('/data', socket)).toBe(expected);
});
