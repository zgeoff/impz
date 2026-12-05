import { expect, test } from 'bun:test';
import { createTestArtifacts } from './create-test-artifacts';
import { readSleepMeta } from './read-sleep-meta';

test('#readSleepMeta reads nothing for an imp with no memory', async () => {
  const ctx = await createTestArtifacts();
  const meta = await readSleepMeta(ctx.db, 'imp-a');

  expect(meta).toBeNull();
});
