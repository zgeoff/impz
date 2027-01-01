import { expect, test } from 'bun:test';
import { createDiskBudget } from '../../../core/files/disk-budget';
import { createMemoryArtifactRepository } from '../../../test-utils/imp-ops/create-memory-artifact-repository';
import { createTestArtifactSets } from '../../../test-utils/imp-ops/create-test-artifact-sets';
import { readArtifacts } from '../../../test-utils/vm/read-artifacts';

async function setupTest() {
  const memory = createMemoryArtifactRepository();
  const repositories = { registry: memory.repository };

  const source = await createTestArtifactSets({ repositories });

  const target = await createTestArtifactSets({
    repositories,
    parentDir: process.env['IMP_TEST_SMALL_FS'] ?? '',
  });

  return { source, target, repositories };
}

// This needs the small real filesystem that IMP_TEST_SMALL_FS names, which CI mounts as a loop
// XFS, and skips without it.
test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it refuses a fetch that would eat into the reserve of a small filesystem before it stages a byte',
  async () => {
    const ctx = await setupTest();
    const image = await ctx.source.createImage('imp-a', 'x'.repeat(1024 * 1024));

    await ctx.source.sets.publishSet({
      name: 'set-1',
      repository: 'registry',
      artifactIds: [image.id],
      holder: 'pin:test',
      annotations: {},
    });

    // the volume's own free bytes, less half of the 1 MiB image: the image fits the volume but not the reserve
    const before = await ctx.target.storage.readUsage();

    const reserveBytes = before.availableBytes - 512 * 1024;

    const host = ctx.target.createHost({
      repositories: ctx.repositories,
      diskBudget: createDiskBudget({ storage: ctx.target.storage, reserveBytes }),
    });

    const fetching = host.sets.fetchSet({
      name: 'set-1',
      repository: { kind: 'registry' },
      holder: 'pin:fetched',
      tags: 'keep',
    });

    await expect(fetching).rejects.toThrow('not enough free disk');

    const after = await ctx.target.storage.readUsage();

    expect({
      rows: await readArtifacts(ctx.target.db),
      keys: ctx.target.readStoredKeys(),
      isReserveKept: after.availableBytes >= reserveBytes,
    }).toStrictEqual({ rows: [], keys: [], isReserveKept: true });
  },
);
