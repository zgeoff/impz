import { expect, test } from 'bun:test';
import { buildOverdueWarning } from './build-overdue-warning';

test('it warns nobody before two intervals have passed', () => {
  const warning = buildOverdueWarning(
    { intervalMs: 1000, lastSuccessMs: 5000, failure: { code: 'DISK_FULL' } },
    6999,
  );

  expect(warning).toBeNull();
});

test('it warns with the code of the last failure once two intervals have passed', () => {
  const warning = buildOverdueWarning(
    { intervalMs: 1000, lastSuccessMs: 5000, failure: { code: 'DISK_FULL' } },
    7000,
  );

  expect(warning).toStrictEqual({
    code: 'BACKUP_OVERDUE',
    message:
      'BACKUP_OVERDUE: no backup has worked for 2 intervals; the last run failed with DISK_FULL; `impz backups run` tries again and says why it fails',
  });
});

test.each([
  { state: 'no run has failed', failure: null },
  { state: 'the last failure has no code', failure: { code: null } },
])('it names no code when $state', (row) => {
  const warning = buildOverdueWarning(
    { intervalMs: 1000, lastSuccessMs: 5000, failure: row.failure },
    7000,
  );

  expect(warning).toStrictEqual({
    code: 'BACKUP_OVERDUE',
    message:
      'BACKUP_OVERDUE: no backup has worked for 2 intervals; `impz backups run` tries again and says why it fails',
  });
});
