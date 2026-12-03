import { expect, test } from 'bun:test';
import { buildStubWakeDependencies } from './build-stub-wake-dependencies';

test('it builds dependencies that find no spent memory and no kill', async () => {
  const wake = buildStubWakeDependencies();

  const spentAt = await wake.readSpentMemoryAt('imp-1');

  expect([spentAt, wake.readOomKills('imp-1')]).toStrictEqual([null, null]);
});

test('it keeps the dependency that a test overrides', async () => {
  const wake = buildStubWakeDependencies({ readSpentMemoryAt: () => Promise.resolve(42) });

  const spentAt = await wake.readSpentMemoryAt('imp-1');

  expect(spentAt).toBe(42);
});
