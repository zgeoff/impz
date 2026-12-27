import { expect, test } from 'bun:test';
import { buildHealth } from './build-health';

test('it lists warning messages in registration order without changing readiness', () => {
  const health = buildHealth(
    [
      { name: 'orchard', listWarnings: () => [{ code: 'DRY', message: 'Water the orchard.' }] },
      { name: 'cellar', listWarnings: () => [{ code: 'WARM', message: 'Cool the cellar.' }] },
    ],
    true,
    ['Restart the host.'],
  );

  expect(health).toStrictEqual({
    status: 'ok',
    ready: true,
    warnings: ['Restart the host.', 'Water the orchard.', 'Cool the cellar.'],
  });
});

test.each([
  { core: true, part: false },
  { core: false, part: true },
])('it stays unready while the host or a part is starting ($core, $part)', (example) => {
  const health = buildHealth([{ name: 'orchard', isReady: () => example.part }], example.core, []);

  expect(health).toStrictEqual({ status: 'ok', ready: false, warnings: [] });
});
