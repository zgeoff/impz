import { expect, test } from 'bun:test';
import { createTestArtifacts } from './create-test-artifacts';

test('it makes an image that retention marked removing and kept', async () => {
  const ctx = await createTestArtifacts();

  await ctx.seed.impDisk('imp-a', 'abc');

  const artifact = await ctx.seed.removingArtifact();
  const rows = await ctx.db.selectFrom('artifacts').select(['id', 'state']).execute();

  expect(rows).toStrictEqual([{ id: artifact.id, state: 'removing' }]);
});

test('it takes the kind from the input', async () => {
  const ctx = await createTestArtifacts();

  await ctx.seed.impDisk('imp-a', 'abc');

  const artifact = await ctx.seed.removingArtifact({ kind: 'template' });

  expect(artifact.kind).toBe('template');
});
