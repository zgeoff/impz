import { expect, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import invariant from 'tiny-invariant';
import { createTestArtifacts } from './create-test-artifacts';

test('it stores an artifact of an imp disk under its key in the data dir', async () => {
  const ctx = await createTestArtifacts();

  await ctx.seed.impDisk('imp-a', 'disk');

  const created = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  invariant(created.kind === 'created');

  expect(ctx.readStoredKeys()).toStrictEqual([created.artifact.id]);
});

test('it removes its data dir when the test finishes', async () => {
  const ctx = await createTestArtifacts();

  onTestFinished(() => {
    expect(existsSync(ctx.dataDir)).toBe(false);
  });
});

test('it makes a tar archive that holds the given files', async () => {
  const ctx = await createTestArtifacts();
  const path = await ctx.seed.tarArchive('root.tar', { 'etc/hostname': 'imp-a' });
  const actual = await Bun.file(path).exists();

  expect(actual).toBe(true);
});
