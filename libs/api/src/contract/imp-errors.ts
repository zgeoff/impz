import type { ErrorMap } from '@orpc/contract';
import * as z from 'zod';
import { partErrors } from '../generated/public-parts';
import { AccessGrantSchema } from '../schemas/access-grant-schema';
import { ImpStateSchema } from '../schemas/imp-schema';
import { NameSchema } from '../schemas/name-schema';
import { ColdBootsSchema, InvalidResumeDataSchema } from '../schemas/session-output-schema';

const ResourceKindSchema = z.enum([
  'imp',
  'image',
  'checkpoint',
  'session',
  'service',
  'secret',
  'grant',
  'backup',
  'token',
  'ssh-key',
  'network',
  'oauth-client',
  'oauth-grant',
  'oauth-passkey',
  'database-copy',
  'operation',
]);

const ResourceDataSchema = z.object({
  kind: ResourceKindSchema,
  name: z.string(),

  reason: z.enum(['binding_changed', 'id_changed']).optional(),
});

const ForbiddenReasonSchema = z.enum(['imp_out_of_scope', 'not_grantable', 'scope']);

export type ForbiddenReason = z.infer<typeof ForbiddenReasonSchema>;

// `closest` is the caller's grant that reaches the most of what the call touched, or null
const ForbiddenDataSchema = z.object({
  reason: ForbiddenReasonSchema.nullable(),
  closest: AccessGrantSchema.nullable(),
});

// The client raises impd_outdated itself, for an impd too old to check an
// exec requirement; impd never sends it.
const PreconditionDataSchema = z.object({
  reason: z.enum(['broker_not_ready', 'impd_outdated']),
  detail: z.string(),
});

const ProtectedImpSchema = z.object({
  name: NameSchema,
  ramMib: z.int().nonnegative(),
  leased: z.boolean(),
  busy: z.boolean(),
});

export const LEGACY_ERRORS = {
  NOT_FOUND: { message: 'Not found', data: ResourceDataSchema },
  CONFLICT: {
    message: 'Already exists',

    // the checkpoint that has the label already
    data: ResourceDataSchema.extend({ checkpointID: z.string().optional() }),
  },

  FORBIDDEN: { message: 'Not allowed', data: ForbiddenDataSchema.optional() },

  PRECONDITION_FAILED: {
    message: 'Not possible on this host',
    data: PreconditionDataSchema.optional(),
  },
  RAM_BUDGET_EXCEEDED: {
    message: 'Not enough RAM budget, even after sleeping idle imps',
    data: z.object({
      budgetMib: z.int().nonnegative(),
      usedMib: z.int().nonnegative(),
      requestedMib: z.int().nonnegative(),

      neededMib: z.int().nonnegative().optional(),
      protected: z.array(ProtectedImpSchema).readonly().optional(),
      protectedHidden: z.int().nonnegative().optional(),
    }),
  },

  SERVICE_UNAVAILABLE: { message: 'impd is stopping' },
  INVALID_STATE: {
    message: 'The imp is not in a state that allows this',
    data: z.object({
      state: ImpStateSchema,
      allowed: z.array(ImpStateSchema),

      coldBoots: ColdBootsSchema.optional(),
    }),
  },

  INVALID_RESUME: {
    message: 'The resume offset is past the end of the output',
    data: InvalidResumeDataSchema,
  },

  DISK_FULL: {
    message: 'Not enough free disk on the host',

    // left out when a write filled the disk, which gives no numbers
    data: z
      .object({
        availableBytes: z.int().nonnegative(),
        reserveBytes: z.int().nonnegative(),
        requestedBytes: z.int().nonnegative(),
      })
      .optional(),
  },

  CHECKPOINT_BUDGET_EXCEEDED: {
    message: 'The imp holds as many checkpoints as its budget allows',
    data: z.object({
      budget: z.enum(['count', 'bytes']),
      limit: z.int().nonnegative(),
      used: z.int().nonnegative(),
      requested: z.int().nonnegative(),
    }),
  },

  AGENT_OUTDATED: { message: "The imp's agent is too old for this" },

  MOVING: {
    message: 'The imp is moving between hosts',
    data: z.object({ retryAfterS: z.int().positive() }),
  },

  PARKED: {
    message: 'Only remove works on this imp',
    data: z.object({ operationId: z.string(), why: z.string() }),
  },

  MINT_FAILED: {
    message: 'GitHub refused to mint a token for this secret',
    data: z.object({
      // null when GitHub answered 5xx, answered nothing, or the JWT could not be signed
      status: z.int().nullable(),
      message: z.string(),
    }),
  },
} satisfies ErrorMap;

export const CAPTURE_ERRORS = {
  FREEZE_LOST: { message: 'The guest freeze could not be confirmed through the disk copy' },
} satisfies ErrorMap;

export const RESTORE_ERRORS = {
  FILES_MISSING: { message: 'The saved files are missing' },
  TOO_LATE: { message: 'The operation can no longer be cancelled' },
} satisfies ErrorMap;

export const POLICY_ERRORS = {
  POLICY_NOT_IN_FORCE: { message: 'The stored network policy may not be in force' },
} satisfies ErrorMap;

// Codes of oRPC's own, whose statuses it knows. A part names one as a refusal, and declares none.
export const COMMON_ERRORS = {
  BAD_REQUEST: { message: 'The call is wrong' },
  BAD_GATEWAY: { message: 'A server that impd asked did not answer as it should' },
  TOO_MANY_REQUESTS: {
    message: 'Too many of these calls run at once',
    data: z.object({ retryAfterS: z.int().positive() }),
  },
} satisfies ErrorMap;

export const IMP_ERRORS = {
  ...LEGACY_ERRORS,
  ...COMMON_ERRORS,
  ...RESTORE_ERRORS,
  ...POLICY_ERRORS,
  ...CAPTURE_ERRORS,
  ...partErrors,
} satisfies ErrorMap;
