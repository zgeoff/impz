import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { commitVmMemory } from './commit-vm-memory';

function setupTest() {
  const dataDir = mkdtempSync(join(tmpdir(), 'imp-commit-memory-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const paths = buildTestVmPaths(dataDir, 'imp1');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.disk, 'disk');

  return { paths };
}

test('#commitVmMemory puts both new files in place', async () => {
  const ctx = setupTest();

  writeFileSync(ctx.paths.vmstate, 'old state');
  writeFileSync(ctx.paths.memFile, 'old memory');
  writeFileSync(`${ctx.paths.vmstate}.new`, 'new state');
  writeFileSync(`${ctx.paths.memFile}.new`, 'new memory');

  await commitVmMemory(ctx.paths, ctx.paths);

  expect({
    state: readFileSync(ctx.paths.vmstate, 'utf8'),
    memory: readFileSync(ctx.paths.memFile, 'utf8'),
    isStateNewKept: existsSync(`${ctx.paths.vmstate}.new`),
    isMemoryNewKept: existsSync(`${ctx.paths.memFile}.new`),
  }).toStrictEqual({
    state: 'new state',
    memory: 'new memory',
    isStateNewKept: false,
    isMemoryNewKept: false,
  });
});

test('#commitVmMemory finishes an interrupted snapshot commit, where one file moved and the other still ends in .new', async () => {
  const ctx = setupTest();

  // the first commit moved the state file and was cut before it moved the memory file
  writeFileSync(ctx.paths.vmstate, 'new state');
  writeFileSync(ctx.paths.memFile, 'old memory');
  writeFileSync(`${ctx.paths.memFile}.new`, 'new memory');

  await commitVmMemory(ctx.paths, ctx.paths);

  expect({
    state: readFileSync(ctx.paths.vmstate, 'utf8'),
    memory: readFileSync(ctx.paths.memFile, 'utf8'),
    isMemoryNewKept: existsSync(`${ctx.paths.memFile}.new`),
  }).toStrictEqual({ state: 'new state', memory: 'new memory', isMemoryNewKept: false });
});
