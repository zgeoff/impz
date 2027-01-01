import { expect, test } from 'bun:test';
import { parseStoredBackupRestore } from './parse-stored-backup-restore';

test('it reads the time of the backup from the text that the operation of a restore holds', () => {
  const report = {
    imps: [{ id: 'imp-1', name: 'web', project: 'shop' }],
    skippedGrants: [{ imp: 'web', secret: 'npm', reason: 'no such secret' }],
    failed: [{ imp: 'shop/api', reason: 'the bucket timed out' }],
    backup: { id: 'snap-1', time: new Date('2026-10-02T06:00:00Z') },
  };

  const stored = { ...report, backup: { id: 'snap-1', time: '2026-10-02T06:00:00.000Z' } };

  expect(parseStoredBackupRestore(stored)).toStrictEqual(report);
});

test('it reads the restore of one imp, which names no backup', () => {
  const report = { imps: [], skippedGrants: [] };

  expect(parseStoredBackupRestore(report)).toStrictEqual(report);
});
