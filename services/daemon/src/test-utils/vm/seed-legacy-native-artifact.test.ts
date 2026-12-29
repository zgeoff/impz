import { expect, test } from 'bun:test';
import { createTestDatabase } from '../platform/create-test-database';
import { seedLegacyNativeArtifact } from './seed-legacy-native-artifact';

test('it records the supplied legacy native digest and disk key', async () => {
  const ctx = await createTestDatabase();

  await seedLegacyNativeArtifact(ctx.db, 'md-older', 'older-wire-digest');

  const rows = await ctx.db
    .selectFrom('artifacts')
    .select(['id', 'kind', 'storage_key', 'digest', 'parts', 'state'])
    .execute();

  expect(rows).toStrictEqual([
    {
      id: 'md-older',
      kind: 'move-disk',
      storage_key: 'md-older',
      digest: 'older-wire-digest',
      parts: '["zfs-stream"]',
      state: 'ready',
    },
  ]);
});
