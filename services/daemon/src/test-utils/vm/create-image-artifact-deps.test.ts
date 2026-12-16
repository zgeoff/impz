import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import invariant from 'tiny-invariant';
import { runChecked } from '../../platform/process/run-checked';
import { buildArtifactsDir } from '../../vm/storage/build-imp-paths';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { createImageArtifactDeps } from './create-image-artifact-deps';

async function setupTest() {
  const dataDir = await mkdtemp(join(tmpdir(), 'impd-image-artifact-deps-'));
  const db = await openMigratedCopy();

  onTestFinished(async () => {
    await db.destroy();

    await rm(dataDir, { recursive: true, force: true });
  });

  const storage = createXfsBackend({ run: runCommand, now: Date.now, dataDir });
  const deps = createImageArtifactDeps({ db, storage, now: () => 1000 });
  const tree = join(dataDir, 'tree');

  mkdirSync(tree, { recursive: true });
  writeFileSync(join(tree, 'hello'), 'hi');

  await runChecked(['tar', '-cf', join(dataDir, 'root.tar'), '-C', tree, '.'], {}, runCommand);

  return { dataDir, db, deps, tarPath: join(dataDir, 'root.tar') };
}

test('it gives an artifact service that makes an image artifact from a tar', async () => {
  const ctx = await setupTest();

  const result = await ctx.deps.findArtifacts().createArtifact({
    kind: 'image',
    origin: null,
    source: { kind: 'tar', path: ctx.tarPath },
    tag: { scope: 'images', name: 'web' },
  });

  invariant(result.kind === 'created');

  const artifactDir = join(buildArtifactsDir(ctx.dataDir), result.artifact.storageKey);

  expect(existsSync(join(artifactDir, 'rootfs.ext4'))).toBeTrue();
});

test('it gives a retention pass that removes the files of an artifact that nothing names', async () => {
  const ctx = await setupTest();

  const result = await ctx.deps.findArtifacts().createArtifact({
    kind: 'image',
    origin: null,
    source: { kind: 'tar', path: ctx.tarPath },
    tag: { scope: 'images', name: 'web' },
  });

  invariant(result.kind === 'created');

  await ctx.deps.findArtifacts().releaseArtifact(result.artifact.id, {
    tag: { scope: 'images', name: 'web' },
  });

  await ctx.deps.readRetention()();

  const artifactDir = join(buildArtifactsDir(ctx.dataDir), result.artifact.storageKey);

  expect(existsSync(artifactDir)).toBeFalse();
});
