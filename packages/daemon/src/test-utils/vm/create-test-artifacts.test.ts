import { expect, test } from 'bun:test';
import { createTestArtifacts } from './create-test-artifacts';

test('it stores an artifact of an imp disk under its key in the data dir', async () => {
  const ctx = await createTestArtifacts();

  ctx.seedImpDisk('imp-a', 'disk');

  const created = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  expect([ctx.readStoredKeys(), ctx.readStoredFile(created.id, 'disk.ext4')]).toStrictEqual([
    [created.id],
    'disk',
  ]);
});
