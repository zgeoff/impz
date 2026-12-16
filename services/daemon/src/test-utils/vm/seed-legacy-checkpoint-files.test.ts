import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';
import { seedLegacyCheckpointFiles } from './seed-legacy-checkpoint-files';

async function setupTest() {
  const dataDir = await mkdtemp(join(tmpdir(), 'impd-seed-legacy-checkpoint-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  return {
    dataDir,
    storage: { resolveImpPaths: (impId: string) => buildImpPaths(dataDir, impId) },
  };
}

test('it copies the disk of the imp to the checkpoint folder', async () => {
  const ctx = await setupTest();

  const paths = ctx.storage.resolveImpPaths('a');

  mkdirSync(paths.directory, { recursive: true });
  writeFileSync(paths.disk, 'disk of a');
  seedLegacyCheckpointFiles(ctx.storage, 'a', 'cp-1');

  expect(readFileSync(join(paths.checkpointsDir, 'cp-1', 'disk.ext4'), 'utf8')).toBe('disk of a');
});
