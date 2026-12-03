import { expect, mock, test } from 'bun:test';
import { buildStubPressureSwitch } from './build-stub-pressure-switch';

test('it answers with the wrapped storage until a pressure is set', async () => {
  const pressure = buildStubPressureSwitch();

  const storage = pressure.wrap({
    readUsage: () => Promise.resolve({ usedBytes: 10, availableBytes: 90 }),
  });

  const usage = await storage.readUsage();

  expect(usage).toStrictEqual({ usedBytes: 10, availableBytes: 90 });
});

test('it answers with the pressure once a test sets one', async () => {
  const pressure = buildStubPressureSwitch();

  const storage = pressure.wrap({
    readUsage: () => Promise.resolve({ usedBytes: 10, availableBytes: 90 }),
  });

  pressure.setPressure({ usedBytes: 90, availableBytes: 10 });

  const usage = await storage.readUsage();

  expect(usage).toStrictEqual({ usedBytes: 90, availableBytes: 10 });
});

test('it keeps the other members of the wrapped storage', () => {
  const pressure = buildStubPressureSwitch();
  const removeArtifact = mock(() => Promise.resolve());

  const storage = pressure.wrap({
    readUsage: () => Promise.resolve({ usedBytes: 10, availableBytes: 90 }),
    removeArtifact,
  });

  expect(storage.removeArtifact).toBe(removeArtifact);
});
