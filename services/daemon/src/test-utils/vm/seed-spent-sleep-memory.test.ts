import { expect, test } from 'bun:test';
import { createTestArtifacts } from './create-test-artifacts';
import { readSleepFiles } from './read-sleep-files';
import { readSleepMeta } from './read-sleep-meta';
import { seedSleepMemory } from './seed-sleep-memory';
import { seedSpentSleepMemory } from './seed-spent-sleep-memory';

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

test('#seedSpentSleepMemory takes the tag off the memory and keeps it held by the imp', async () => {
  const ctx = await setupTest();

  await seedSleepMemory(ctx, 'imp-a', 1234, ctx.identity);
  await seedSpentSleepMemory(ctx, 'imp-a');

  const meta = await readSleepMeta(ctx.db, 'imp-a');
  const held = await readSleepFiles(ctx, 'imp-a');

  expect({ meta, isHeld: held !== null }).toStrictEqual({ meta: null, isHeld: true });
});
