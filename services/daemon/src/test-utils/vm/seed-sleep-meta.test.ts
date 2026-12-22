import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { createTestArtifacts } from './create-test-artifacts';
import { readSleepMeta } from './read-sleep-meta';
import { seedSleepMemory } from './seed-sleep-memory';
import { seedSleepMeta } from './seed-sleep-meta';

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

test('#seedSleepMeta replaces the meta that the imp sleeps on', async () => {
  const ctx = await setupTest();

  await seedSleepMemory(ctx, 'imp-a', 1234, ctx.identity);

  const meta = await readSleepMeta(ctx.db, 'imp-a');

  invariant(meta);

  await seedSleepMeta(ctx.db, 'imp-a', { ...meta, agentVersion: '0.0.1' });

  const replaced = await readSleepMeta(ctx.db, 'imp-a');

  expect(replaced?.agentVersion).toBe('0.0.1');
});

test('#seedSleepMeta refuses an imp that sleeps on no memory', async () => {
  const ctx = await setupTest();

  const meta = { ...ctx.identity, createdAt: 1, memoryMib: 1, ramMib: 1 };

  await expect(seedSleepMeta(ctx.db, 'imp-a', meta)).rejects.toThrow('imp-a sleeps on no memory');
});
