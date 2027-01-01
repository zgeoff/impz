import {
  NameSchema,
  NoInputSchema,
  WaitSecondsSchema,
  buildChangedSchema,
  procedure,
} from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import {
  BackupCheckSubsetSchema,
  BackupRestoreSchema,
  BackupRunSchema,
  BackupStatusSchema,
  SavedImpRefSchema,
} from '@impz/api/public/backup-status-schema';
import * as z from 'zod';

// The published error types of these calls, from before the part declared them.
const REFUSALS = [
  'NOT_FOUND',
  'CONFLICT',
  'PRECONDITION_FAILED',
  'RAM_BUDGET_EXCEEDED',
  'SERVICE_UNAVAILABLE',
  'INVALID_STATE',
  'INVALID_RESUME',
  'DISK_FULL',
  'CHECKPOINT_BUDGET_EXCEEDED',
  'AGENT_OUTDATED',
  'MOVING',
  'PARKED',
  'MINT_FAILED',
] as const;

// A backup holds every imp, and a restore can bring back any of them. Each call answers once its
// work is stored, or at its end with `waitSeconds`.
const WORK = {
  access: { scope: 'manage', on: 'host' },
  refusals: REFUSALS,
  answersWithin: null,
  whenCallerLeaves: 'goes on',
  canRepeat: true,
  onClaimedImp: 'names no imp',
} as const;

export const PUBLIC = {
  flags: { backups: 'has backups off' },
  procedures: {
    backups: {
      run: procedure(WORK)
        .input(z.strictObject({ waitSeconds: WaitSecondsSchema }).optional())
        .output(buildChangedSchema(BackupRunSchema)),

      list: procedure({ ...WORK, access: { scope: 'read', on: 'host' } })
        .input(NoInputSchema)
        .output(BackupStatusSchema),

      restore: procedure({ ...WORK, canRepeat: false })
        .input(
          z.strictObject({
            name: SavedImpRefSchema.optional(),
            all: z.boolean().optional(),
            at: z.date().optional(),
            as: NameSchema.optional(),
            merge: z.boolean().optional(),
            waitSeconds: WaitSecondsSchema,
          }),
        )
        .output(buildChangedSchema(BackupRestoreSchema)),

      check: procedure(WORK)
        .input(
          z.strictObject({
            subset: BackupCheckSubsetSchema.optional(),
            waitSeconds: WaitSecondsSchema,
          }),
        )
        .output(buildChangedSchema(z.null())),
    },
  },
} as const satisfies PublicPart;
