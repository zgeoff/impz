import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildArtifactsDir } from '../build-imp-paths';
import { createXfsBackend } from '../create-xfs-backend';
import { createStorageGate } from '../storage-gate';
import { createJoinedArtifactStorage } from './create-joined-artifact-storage';

async function setupTest() {
  const dataDir = await mkdtemp(join(tmpdir(), 'impd-joined-test-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const backend = createXfsBackend({
    dataDir,
    cloneFile: (source, target) => {
      writeFileSync(target, readFileSync(source));

      return Promise.resolve();
    },
  });

  const gate = createStorageGate();

  return { dataDir, backend, gate, joined: createJoinedArtifactStorage(backend, gate) };
}

test('it keeps the staging and the final folder of a create that starts while a sweep holds the gate', async () => {
  const ctx = await setupTest();

  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();

  const sweep = ctx.gate.runAlone(async () => {
    started.resolve();

    await release.promise;

    return ctx.backend.dropUnnamed(
      {
        impIds: new Set(),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
      },
      { isDryRun: false, isOrphans: false },
    );
  }, 10_000);

  await started.promise;

  const create = ctx.joined.writeArtifactTree('new-op1', (directory) => {
    writeFileSync(join(directory, 'disk.ext4'), 'bytes');

    return Promise.resolve();
  });

  release.resolve();

  await Promise.all([sweep, create]);

  const artifactsDir = buildArtifactsDir(ctx.dataDir);
  const staged = existsSync(join(artifactsDir, 'new-op1', 'disk.ext4'));

  await ctx.joined.renameArtifact('new-op1', 'img-1');

  expect(staged).toBeTrue();
  expect(existsSync(join(artifactsDir, 'img-1', 'disk.ext4'))).toBeTrue();
});
