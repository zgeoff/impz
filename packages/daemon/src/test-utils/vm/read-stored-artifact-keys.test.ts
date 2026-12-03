import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildArtifactsDir } from '../../vm/storage/build-imp-paths';
import { readStoredArtifactKeys } from './read-stored-artifact-keys';

async function setupTest() {
  const dataDir = await mkdtemp(join(tmpdir(), 'impd-stored-keys-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  return { dataDir };
}

test('it lists the stored keys in order', async () => {
  const ctx = await setupTest();

  mkdirSync(join(buildArtifactsDir(ctx.dataDir), 'img-b'), { recursive: true });
  mkdirSync(join(buildArtifactsDir(ctx.dataDir), 'img-a'), { recursive: true });

  expect(readStoredArtifactKeys(ctx.dataDir)).toStrictEqual(['img-a', 'img-b']);
});

test('it lists nothing for a host that stored no artifact', async () => {
  const ctx = await setupTest();

  expect(readStoredArtifactKeys(ctx.dataDir)).toStrictEqual([]);
});
