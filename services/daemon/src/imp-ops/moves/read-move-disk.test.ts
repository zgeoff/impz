import { expect, test } from 'bun:test';
import { truncateSync } from 'node:fs';
import { runCommand } from '@impz/process-bun';
import { createTestArtifacts } from '../../test-utils/vm/create-test-artifacts';
import { runPartHashes } from '../../vm/storage/artifacts/run-part-hashes';
import { readMoveDisk } from './read-move-disk';

// The disk starts as the three bytes `abc`
async function setupTest() {
  const base = await createTestArtifacts();

  await base.seed.impDisk('imp-a', 'abc');

  const created = await base.artifacts.createArtifact({
    kind: 'move-disk',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:a',
  });

  const artifact = base.requireCreated(created);

  return {
    ...base,
    artifact,

    // The artifact recorded the size it took when it was made, so a later stretch of the disk
    // file leaves a hole that the recorded size doesn't count, as a sparse disk does.
    stretchDisk: async (bytes: number) => {
      const path = await base.storage.openPart(artifact.storageKey, 'disk');

      truncateSync(path, bytes);
    },
    seal: () =>
      base
        .createStack({ hashParts: (paths, signal) => runPartHashes(paths, signal, runCommand) })
        .sealer.reconciler.reconcile(base.reconcilerContext),
  };
}

test('it reads the length of a sparse disk from its part digest, and not the size the artifact takes', async () => {
  const ctx = await setupTest();

  await ctx.stretchDisk(8 * 1024 * 1024);
  await ctx.seal();

  const disk = await readMoveDisk(ctx, [ctx.artifact.id]);

  expect(disk).toMatchObject({ logicalBytes: 8 * 1024 * 1024 });

  expect(disk).toSatisfy(
    (value) => typeof value !== 'string' && value.artifact.sizeBytes < 1024 * 1024,
  );
});

test('it says why a set holds no move-disk artifact', async () => {
  const ctx = await setupTest();
  const disk = await readMoveDisk(ctx, []);

  expect(disk).toBeString();
});
