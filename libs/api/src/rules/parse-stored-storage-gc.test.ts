import { expect, test } from 'bun:test';
import { parseStoredStorageGc } from './parse-stored-storage-gc';

test('it reads the dates of what a clean-up kept from the text that its operation holds', () => {
  const kept = {
    kind: 'imp' as const,
    location: '/var/lib/imp/imps/lost',
    bytes: 4096,
    snapshots: ['before'],
  };

  const report = {
    dryRun: false,
    dropped: [{ kind: 'image' as const, id: 'sha256:old' }],
    kept: [
      { ...kept, id: 'lost', createdAt: new Date('2026-10-02T06:00:00Z') },
      { ...kept, id: 'undated', createdAt: null },
    ],
    failed: [{ name: 'secrets' as const, error: 'the folder is read-only' }],
  };

  const stored = {
    ...report,
    kept: [
      { ...kept, id: 'lost', createdAt: '2026-10-02T06:00:00.000Z' },
      { ...kept, id: 'undated', createdAt: null },
    ],
  };

  expect(parseStoredStorageGc(stored)).toStrictEqual(report);
});
