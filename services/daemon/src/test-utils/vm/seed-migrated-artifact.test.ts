import { expect, test } from 'bun:test';
import { createTestArtifacts } from './create-test-artifacts';

test('it makes a ready image with no digest that the seal defers', async () => {
  const ctx = await createTestArtifacts();

  await ctx.seed.impDisk('imp-a', 'abc');

  const artifact = await ctx.seed.migratedArtifact();

  const rows = await ctx.db
    .selectFrom('artifacts')
    .select(['id', 'state', 'digest', 'seal_deferred'])
    .execute();

  expect(rows).toStrictEqual([{ id: artifact.id, state: 'ready', digest: null, seal_deferred: 1 }]);
});

test('it takes the kind from the input', async () => {
  const ctx = await createTestArtifacts();

  await ctx.seed.impDisk('imp-a', 'abc');

  const artifact = await ctx.seed.migratedArtifact({ kind: 'template' });

  expect(artifact.kind).toBe('template');
});
