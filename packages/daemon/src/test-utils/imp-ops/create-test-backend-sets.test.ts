import { expect, test } from 'bun:test';
import { createMemoryArtifactRepository } from './create-memory-artifact-repository';
import { createTestBackendSets } from './create-test-backend-sets';

test.each(['xfs', 'zfs'] as const)(
  '#createTestBackendSets captures a stopped imp disk on %s with its bytes',
  async (backend) => {
    const memory = createMemoryArtifactRepository();

    const ctx = await createTestBackendSets(backend, memory.repository);

    await ctx.source.seed.impDisk('imp-a', 'a disk');

    const created = await ctx.host.artifacts.createArtifact({
      kind: 'move-disk',
      origin: { impId: 'imp-a' },
      source: { kind: 'imp-disk', impId: 'imp-a' },
      holder: 'set:move/t1',
    });

    const disk = ctx.source.requireCreated(created);

    const part = await ctx.source.storage.openPart(disk.id, 'disk');
    const content = await Bun.file(part).text();

    expect(content).toBe('a disk');
  },
);
