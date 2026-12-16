import { expect, test } from 'bun:test';
import { runCommand } from '@impz/process-bun';
import { runPartHashes } from '../../vm/storage/artifacts/run-part-hashes';
import { createTestArtifacts } from './create-test-artifacts';
import { seedMissingPartDigests } from './seed-missing-part-digests';

test('it clears the part digests that a seal stored and keeps the digest', async () => {
  const ctx = await createTestArtifacts();

  await ctx.seed.impDisk('imp-a', 'abc');

  const created = await ctx.artifacts.createArtifact({
    kind: 'image',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:a',
  });

  ctx.requireCreated(created);

  await ctx
    .createStack({ hashParts: (paths, signal) => runPartHashes(paths, signal, runCommand) })
    .sealer.reconciler.reconcile(ctx.reconcilerContext);

  await seedMissingPartDigests(ctx.db);

  const row = await ctx.db
    .selectFrom('artifacts')
    .select(['digest', 'part_digests'])
    .executeTakeFirstOrThrow();

  expect({ hasDigest: row.digest !== null, partDigests: row.part_digests }).toStrictEqual({
    hasDigest: true,
    partDigests: null,
  });
});
