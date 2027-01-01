import * as z from 'zod';
import { BackupRestoreSchema } from '../schemas/backup-status-schema';
import type { BackupRestore } from '../schemas/backup-status-schema';

const StoredBackupRestoreSchema = BackupRestoreSchema.unwrap().extend({
  backup: z.object({ id: z.string(), time: z.coerce.date() }).optional(),
});

// The result of a restore's operation, which holds its dates as text.
export function parseStoredBackupRestore(stored: unknown): BackupRestore {
  return StoredBackupRestoreSchema.parse(stored);
}
