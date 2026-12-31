import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import { setupMemoryFiles } from './setup-memory-files';

test('it lets the given group read both files, and nobody but impd write them', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'imp-memory-files-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const files = { vmstate: join(directory, 'vmstate'), memFile: join(directory, 'mem') };

  writeFileSync(files.vmstate, 'state', { mode: 0o600 });
  writeFileSync(files.memFile, 'memory', { mode: 0o600 });

  const gid = process.getgid?.();

  invariant(gid !== undefined);

  await setupMemoryFiles(files, gid);

  const found = [files.vmstate, files.memFile].map((path) => {
    const stats = statSync(path);

    return { gid: stats.gid, mode: stats.mode % 0o1000 };
  });

  expect(found).toStrictEqual([
    { gid, mode: 0o640 },
    { gid, mode: 0o640 },
  ]);
});
