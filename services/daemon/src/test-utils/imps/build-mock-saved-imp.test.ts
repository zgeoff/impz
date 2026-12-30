import { expect, test } from 'bun:test';
import { BackupManifestSchema } from '../../features/backups/backup-manifest';
import { buildMockSavedImp } from './build-mock-saved-imp';

test('it builds an imp that a manifest of a backup can hold', () => {
  const imp = buildMockSavedImp();

  const manifest = BackupManifestSchema.parse({
    version: 2,
    imps: [imp],
    excluded: [],
    skipped: [],
    hostParts: {},
    database: null,
  });

  expect(manifest.imps).toStrictEqual([imp]);
});

test('it names the disk of the imp after an ID that a test sets', () => {
  const imp = buildMockSavedImp({ id: 'imp-1', state: 'asleep' });

  expect(imp).toMatchObject({
    id: 'imp-1',
    state: 'asleep',
    disk: { origin: 'imp-1', path: 'imps/imp-1/disk/rootfs.ext4' },
  });
});
