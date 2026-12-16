import { expect, test } from 'bun:test';
import { buildStubStoragePressure } from './build-stub-storage-pressure';

test('it reads the usage it was given', async () => {
  const storage = buildStubStoragePressure({ usedBytes: 90, availableBytes: 10 });

  const usage = await storage.readUsage();

  expect(usage).toStrictEqual({ usedBytes: 90, availableBytes: 10 });
});
