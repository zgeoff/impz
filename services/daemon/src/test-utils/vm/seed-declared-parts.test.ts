import { expect, test } from 'bun:test';
import { createTestArtifacts } from './create-test-artifacts';
import { seedDeclaredParts } from './seed-declared-parts';

test('it makes a held checkpoint whose row declares the given parts', async () => {
  const ctx = await createTestArtifacts();

  await ctx.seed.impDisk('imp-a', 'abc');

  const artifact = await seedDeclaredParts(ctx, ['disk', 'mem']);
  const rows = await ctx.db.selectFrom('artifacts').select(['id', 'kind', 'parts']).execute();

  expect(rows).toStrictEqual([
    { id: artifact.id, kind: 'checkpoint', parts: JSON.stringify(['disk', 'mem']) },
  ]);
});
