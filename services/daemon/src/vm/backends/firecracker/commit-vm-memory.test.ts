import { expect, onTestFinished, test } from 'bun:test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import type { CommandRunner } from '../../../platform/process/command-runner';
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
  writeFileSync(paths.vmstate, 'new state');
  writeFileSync(paths.memFile, 'new memory');

  return { paths };
}

test('#commitVmMemory leaves the snapshot files where the VM wrote them', async () => {
  const ctx = setupTest();

  await commitVmMemory(ctx.paths, ctx.paths, runCommand);

  expect({
    state: readFileSync(ctx.paths.vmstate, 'utf8'),
    memory: readFileSync(ctx.paths.memFile, 'utf8'),
  }).toStrictEqual({ state: 'new state', memory: 'new memory' });
});

test('#commitVmMemory gives the snapshot files the group of the imp disk', async () => {
  const ctx = setupTest();

  await commitVmMemory(ctx.paths, ctx.paths, runCommand);

  expect(statSync(ctx.paths.memFile).gid).toBe(lstatSync(ctx.paths.disk).gid);
});

test('#commitVmMemory removes the sockets of the VM that wrote the snapshot', async () => {
  const ctx = setupTest();

  mkdirSync(dirname(ctx.paths.apiSocket), { recursive: true });
  writeFileSync(ctx.paths.apiSocket, '');
  writeFileSync(ctx.paths.vsockSocket, '');

  await commitVmMemory(ctx.paths, ctx.paths, runCommand);

  expect([existsSync(ctx.paths.apiSocket), existsSync(ctx.paths.vsockSocket)]).toStrictEqual([
    false,
    false,
  ]);
});

test('#commitVmMemory returns the marks of the steps it ran', async () => {
  const ctx = setupTest();

  const marks = await commitVmMemory(ctx.paths, ctx.paths, runCommand);

  expect(Object.keys(marks)).toStrictEqual(['digHoles', 'flush']);
});

test('#commitVmMemory digs holes in the memory file through the runner it is passed', async () => {
  const ctx = setupTest();
  const commands: (readonly string[])[] = [];

  const run: CommandRunner = (argv) => {
    commands.push(argv);

    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
  };

  await commitVmMemory(ctx.paths, ctx.paths, run);

  expect(commands).toStrictEqual([['fallocate', '--dig-holes', ctx.paths.memFile]]);
});
