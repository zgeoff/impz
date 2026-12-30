import { expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createTestArtifacts } from './create-test-artifacts';
import { listUnheldFiles } from './list-unheld-files';

async function setupTest() {
  const ctx = await createTestArtifacts();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  return ctx;
}

test('it lists nothing for a held artifact', async () => {
  const ctx = await setupTest();

  await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

  await expect(listUnheldFiles(ctx)).resolves.toStrictEqual([]);
});

test('it lists a stored folder that no row names', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.dataDir, 'artifacts', 'fetch-op-1-0'), { recursive: true });

  await expect(listUnheldFiles(ctx)).resolves.toStrictEqual(['fetch-op-1-0']);
});
