import * as z from 'zod';

/* @internal */
export const DroppedStorageSchema = z
  .object({
    kind: z.enum(['imp', 'checkpoint', 'image', 'snapshot', 'memory', 'artifact', 'secrets']),
    id: z.string(),
  })
  .readonly();

export type DroppedStorage = z.infer<typeof DroppedStorageSchema>;

/* @internal */
export const OrphanStorageSchema = z
  .object({
    kind: z.enum(['imp', 'image', 'memory', 'checkpoint', 'artifact', 'secrets']),
    id: z.string(),

    location: z.string(),

    bytes: z.int().nonnegative(),
    createdAt: z.date().nullable(),

    snapshots: z.array(z.string()).readonly(),

    files: z.array(z.string()).readonly().optional(),
  })
  .readonly();

export type OrphanStorage = z.infer<typeof OrphanStorageSchema>;

const FailedCleanerSchema = z
  .object({ name: z.enum(['files', 'secrets']), error: z.string() })
  .readonly();

export const StorageGcSchema = z
  .object({
    dryRun: z.boolean(),
    dropped: z.array(DroppedStorageSchema).readonly(),
    kept: z.array(OrphanStorageSchema).readonly().optional(),

    // what could not be cleaned up, while the rest was
    failed: z.array(FailedCleanerSchema).readonly().optional(),
  })
  .readonly();

export type StorageGc = z.infer<typeof StorageGcSchema>;

// A restore script reads these field names.
export const DatabaseCopySchema = z.object({
  path: z.string(),
  sizeBytes: z.int().nonnegative(),
  lastMigration: z.string(),
  impVersion: z.string(),
  createdAt: z.date(),
  integrity: z.string(),
});
