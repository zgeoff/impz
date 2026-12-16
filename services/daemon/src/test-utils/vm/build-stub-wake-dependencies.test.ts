import { expect, test } from 'bun:test';
import { buildStubWakeDependencies } from './build-stub-wake-dependencies';

test('it builds dependencies that keep no memory and see no kill', async () => {
  const wake = buildStubWakeDependencies();

  const kept = await wake.probeMemoryKept('imp-1');

  expect([kept, wake.readOomKills('imp-1')]).toStrictEqual([false, null]);
});

test('it keeps the dependency that a test overrides', async () => {
  const wake = buildStubWakeDependencies({ probeMemoryKept: () => Promise.resolve(true) });

  const kept = await wake.probeMemoryKept('imp-1');

  expect(kept).toBe(true);
});
