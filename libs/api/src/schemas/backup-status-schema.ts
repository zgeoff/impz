import * as z from 'zod';
import { isImpRef } from './is-imp-ref';

/* @internal */
export const BackupPointSchema = z
  .object({
    id: z.string(),
    time: z.date(),

    imps: z.array(z.string()).readonly(),
  })
  .readonly();

export const BackupStatusSchema = z.object({
  points: z.array(BackupPointSchema).readonly(),
  lastRunAt: z.date().nullable(),
  lastPruneAt: z.date().nullable(),

  lastCheck: z.object({ at: z.date(), error: z.string().optional() }).nullable(),
});

const BackupSkipSchema = z.object({ name: z.string(), reason: z.string() });

export const BackupRunSchema = z.object({
  snapshotID: z.string(),
  imps: z.array(z.string()).readonly(),

  skipped: z.array(BackupSkipSchema).readonly(),

  excluded: z.array(BackupSkipSchema).readonly().optional(),
  dataAddedBytes: z.int().nonnegative(),
  durationMs: z.int().nonnegative(),
  warning: z.string().optional(),
});

const SkippedGrantSchema = z.object({ imp: z.string(), secret: z.string(), reason: z.string() });
const LoweredCpuLimitSchema = z.object({ imp: z.string(), from: z.number(), to: z.number() });
const NotRestorableSchema = z.object({ imp: z.string(), reason: z.string() });

const RestoredDatabaseSchema = z
  .object({
    tokens: z.array(z.string()).readonly(),
    secrets: z.array(z.string()).readonly(),
    skipped: z.array(BackupSkipSchema).readonly(),
  })
  .readonly();

const RestoredImpSchema = z
  .object({ id: z.string(), name: z.string(), project: z.string().nullable() })
  .readonly();

export const BackupRestoreSchema = z
  .object({
    imps: z.array(RestoredImpSchema).readonly(),
    skippedGrants: z.array(SkippedGrantSchema).readonly(),

    notRestorable: z.array(NotRestorableSchema).readonly().optional(),

    loweredCpuLimits: z.array(LoweredCpuLimitSchema).readonly().optional(),
    wasPublic: z.array(z.string()).readonly().optional(),

    // a restore of every imp: the ones here already, which it left as they are; the ones it could
    // not bring back; and the backup it read
    skipped: z.array(z.string()).readonly().optional(),
    failed: z.array(NotRestorableSchema).readonly().optional(),
    backup: z.object({ id: z.string(), time: z.date() }).readonly().optional(),

    database: RestoredDatabaseSchema.optional(),
  })
  .readonly();

// It names an imp of a backup, which this host may not have.
export const SavedImpRefSchema = z.string().refine(isImpRef, 'an imp ID, a name, or project/name');

// The forms restic's --read-data-subset takes: n/t, a percentage, or a size such as 2G.
export const BackupCheckSubsetSchema = z
  .string()
  .regex(/^(?:\d+\/\d+|\d+(?:\.\d+)?%|\d+[KMGT]?)$/v);

export type BackupStatus = z.infer<typeof BackupStatusSchema>;

export type BackupRun = z.infer<typeof BackupRunSchema>;

export type BackupRestore = z.infer<typeof BackupRestoreSchema>;
