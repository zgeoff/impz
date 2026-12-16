import { expect, test } from 'bun:test';
import { createTestArtifacts } from './create-test-artifacts';
import { readSleepMeta } from './read-sleep-meta';
import { seedSleepMemory } from './seed-sleep-memory';

async function setupTest() {
  const ctx = await createTestArtifacts();

  const identity = {
    firecrackerVersion: 'v1.17.0',
    snapshotVersion: 'v12.0.0',
    hostKernel: 'test',
    guestKernel: 'k',
    systemDrive: 'd1',
  };

  return { ...ctx, identity };
}

test('#seedSleepMemory leaves a sleep artifact that its imp sleeps on', async () => {
  const ctx = await setupTest();

  await seedSleepMemory(ctx, 'imp-a', 1234, ctx.identity);

  const meta = await readSleepMeta(ctx.db, 'imp-a');

  expect(meta).toStrictEqual({ ...ctx.identity, createdAt: 1234, memoryMib: 2048, ramMib: 300 });
});

test('#seedSleepMemory leaves the memory files of the sleep on disk', async () => {
  const ctx = await setupTest();
  const artifact = await seedSleepMemory(ctx, 'imp-a', 1234, ctx.identity);

  expect(ctx.readStoredFile(artifact.storageKey, 'mem')).toBe('mem');
});
