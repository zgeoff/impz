import {
  DatabaseCopySchema,
  FitInputSchema,
  FitSchema,
  NameSchema,
  NoInputSchema,
  StorageGcSchema,
  WaitSecondsSchema,
  buildChangedSchema,
  procedure,
} from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import { SystemFeaturesInfoSchema, SystemInfoSchema } from '@impz/api/public/system-info-schema';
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

const READ = {
  access: { scope: 'read', on: 'any' },
  refusals: REFUSALS,
  answersWithin: null,
  whenCallerLeaves: 'goes on',
  canRepeat: true,
  onClaimedImp: 'names no imp',
} as const;

const MANAGE_HOST = { ...READ, access: { scope: 'manage', on: 'host' } } as const;

export const PUBLIC = {
  procedures: {
    system: {
      info: procedure(READ).input(NoInputSchema).output(SystemInfoSchema),

      features: procedure(READ).input(NoInputSchema).output(SystemFeaturesInfoSchema),

      // Whether a create with this input would be refused, and each reason why. It changes nothing,
      // so the audit log leaves it out.
      fits: procedure({
        ...READ,
        access: { scope: 'manage', on: 'any', audit: false },
        refusals: [...REFUSALS, 'BAD_REQUEST'],
      })
        .input(FitInputSchema)
        .output(FitSchema),

      // answers once its work is stored, or at its end with `waitSeconds`
      gc: procedure(MANAGE_HOST)
        .input(
          z.strictObject({
            dryRun: z.boolean().optional(),
            orphans: z.boolean().optional(),
            secretFiles: z.boolean().optional(),
            removeSecretFiles: z.boolean().optional(),
            waitSeconds: WaitSecondsSchema,
          }),
        )
        .output(buildChangedSchema(StorageGcSchema)),

      // the copy holds every imp, token hash and grant
      copyDatabase: procedure({ ...MANAGE_HOST, canRepeat: false })
        .input(z.strictObject({ name: NameSchema.optional() }))
        .output(DatabaseCopySchema),
    },
  },
} as const satisfies PublicPart;
