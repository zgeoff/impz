import { faker } from '@faker-js/faker';
import { exportImp } from '../../core/definition/export-imp';
import type { SavedImp } from '../../features/backups/backup-manifest';
import { BACKUP_TREE } from '../../vm/storage/build-imp-paths';
import { buildMockDefinition } from '../core/build-mock-definition';

export function buildMockSavedImp(overrides: Partial<SavedImp> = {}): SavedImp {
  const id = overrides.id ?? faker.string.uuid();

  return {
    id,
    copy: exportImp('kept', buildMockDefinition(), {}).toJson(),
    state: 'stopped',
    isSynced: true,
    disk: {
      id: `bk-${faker.string.uuid()}`,
      path: BACKUP_TREE.buildDisk(id),
      origin: id,
      wasPending: false,
      diskBytes: 8_589_934_592,
      usedBytes: faker.number.int({ min: 1, max: 1024 ** 3 }),
      createdAtMs: faker.date.past().getTime(),
    },
    files: [],
    ...overrides,
  };
}
