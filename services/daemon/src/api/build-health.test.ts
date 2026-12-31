import { expect, test } from 'bun:test';
import { buildHealth } from './build-health';

test('it lists warning messages in registration order without changing readiness', () => {
  const health = buildHealth(
    [
      { name: 'orchard', listWarnings: () => [{ code: 'DRY', message: 'Water the orchard.' }] },
      { name: 'cellar', listWarnings: () => [{ code: 'WARM', message: 'Cool the cellar.' }] },
    ],
    true,
    { rebootReason: 'a kernel oops', storage: ['Grow the pool.'] },
  );

  expect(health).toStrictEqual({
    status: 'ok',
    ready: true,
    warnings: [
      'host needs a reboot: a kernel oops',
      'Grow the pool.',
      'Water the orchard.',
      'Cool the cellar.',
    ],
  });
});

test('it leaves the reboot to a part that warns of it', () => {
  const warning = { code: 'HOST_NEEDS_REBOOT', message: 'Reboot the orchard.' };

  const health = buildHealth([{ name: 'orchard', listWarnings: () => [warning] }], true, {
    rebootReason: 'a kernel oops',
    storage: [],
  });

  expect(health.warnings).toStrictEqual(['Reboot the orchard.']);
});

test.each([
  { core: true, part: false },
  { core: false, part: true },
])('it stays unready while the host or a part is starting ($core, $part)', (example) => {
  const health = buildHealth([{ name: 'orchard', isReady: () => example.part }], example.core, {
    rebootReason: null,
    storage: [],
  });

  expect(health).toStrictEqual({ status: 'ok', ready: false, warnings: [] });
});
