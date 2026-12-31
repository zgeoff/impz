import { EmptySchema, NameSchema, NoInputSchema, procedure } from '@impz/api/public';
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

// a backup holds every imp, and a restore can bring back any of them
const WORK = {
  access: { scope: 'manage', on: 'host' },
  refusals: REFUSALS,
  answersWithin: { hours: 24 },
  whenCallerLeaves: 'goes on',
  canRepeat: true,
  onClaimedImp: 'names no imp',
} as const;

export const PUBLIC = {
  flags: { backups: 'has backups off' },
  procedures: {
    backups: {
      run: procedure(WORK).input(NoInputSchema).output(BackupRunSchema),

      list: procedure({ ...WORK, access: { scope: 'read', on: 'host' }, answersWithin: null })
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
          }),
        )
        .output(BackupRestoreSchema),

      check: procedure(WORK)
        .input(z.strictObject({ subset: BackupCheckSubsetSchema.optional() }))
        .output(EmptySchema),
    },
  },
} as const satisfies PublicPart;
