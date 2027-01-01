import * as z from 'zod';
import { OrphanStorageSchema, StorageGcSchema } from '../schemas/storage-gc-schema';
import type { StorageGc } from '../schemas/storage-gc-schema';

const StoredOrphanSchema = OrphanStorageSchema.unwrap().extend({
  createdAt: z.coerce.date().nullable(),
});

const StoredStorageGcSchema = StorageGcSchema.unwrap().extend({
  kept: z.array(StoredOrphanSchema).optional(),
});

// The result of a clean-up's operation, which holds its dates as text.
export function parseStoredStorageGc(stored: unknown): StorageGc {
  return StoredStorageGcSchema.parse(stored);
}
