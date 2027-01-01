import {
  AuditEntrySchema,
  IdentityStageKeyInputSchema,
  IdentityTrustDocumentSchema,
  ImpRefSchema,
  NoInputSchema,
  RefusedRequestSchema,
  procedure,
} from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import * as z from 'zod';

// Keep published error types when switching the calls to the part registry.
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

const COMMON = {
  refusals: REFUSALS,
  answersWithin: null,
  whenCallerLeaves: 'goes on',
} as const;

const AUDIT = {
  ...COMMON,
  access: { scope: 'read', on: 'any', filter: 'name', audit: false },
  canRepeat: true,
  onClaimedImp: 'answers',
} as const;

const AuditInputSchema = z.strictObject({
  name: ImpRefSchema.optional(),
  limit: z.int().min(1).max(1000).optional(),
});

export const PUBLIC = {
  // True on an impd that reads a rule's `identity` and has an issuer. An impd without it drops the
  // field unread and sends the guest's own header.
  flags: { secretIdentity: 'has no identity issuer, or is older than identity tokens' },

  // of a command that must have the broker
  errors: {
    BROKER_NOT_READY: { status: 412, message: 'The guest is not set up for the broker' },
  },
  procedures: {
    audit: {
      list: procedure(AUDIT).input(AuditInputSchema).output(z.array(AuditEntrySchema)),
      refused: procedure(AUDIT).input(AuditInputSchema).output(z.array(RefusedRequestSchema)),
    },
    identity: {
      jwks: procedure({
        ...COMMON,
        access: { scope: 'read', on: 'any' },
        canRepeat: true,
        onClaimedImp: 'names no imp',
      })
        .input(NoInputSchema)
        .output(IdentityTrustDocumentSchema),

      // a repeat finds the switch of the first call waiting
      stageKey: procedure({
        ...COMMON,
        refusals: [...REFUSALS, 'BAD_REQUEST'],
        access: { scope: 'manage', on: 'host' },
        canRepeat: false,
        onClaimedImp: 'names no imp',
      })
        .input(IdentityStageKeyInputSchema)
        .output(IdentityTrustDocumentSchema),
    },
  },
} as const satisfies PublicPart;
