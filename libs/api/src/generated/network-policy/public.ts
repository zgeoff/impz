import {
  EgressPolicyInputSchema,
  EgressPolicySchema,
  EmptySchema,
  ImpRefInputSchema,
  ImpRefSchema,
  NameInputSchema,
  NameSchema,
  NetworkJoinSchema,
  NetworkSchema,
  NoInputSchema,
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
  canRepeat: true,
} as const;

const IMP_READ = {
  ...COMMON,
  access: { scope: 'read', on: 'imp', fields: ['name'] },
  onClaimedImp: 'answers',
} as const;

const WRITE_REFUSALS = [...REFUSALS, 'FIREWALL_REFUSED', 'POLICY_NOT_IN_FORCE'] as const;

const IMP_WRITE = {
  ...COMMON,
  refusals: WRITE_REFUSALS,
  access: { scope: 'manage', on: 'imp', fields: ['name'] },
  onClaimedImp: 'refused',
} as const;

const HOST_WRITE = {
  ...COMMON,
  refusals: WRITE_REFUSALS,
  access: { scope: 'manage', on: 'host' },
  canRepeat: false,
  onClaimedImp: 'names no imp',
} as const;

const MemberInputSchema = z.strictObject({ network: NameSchema, name: ImpRefSchema });

const PolicyAnswerSchema = z.object({
  policy: EgressPolicySchema,

  // null when every connection that the policy forbids has ended, else why one may still be open
  stillOpen: z.string().nullable(),
});

export const PUBLIC = {
  errors: {
    FIREWALL_REFUSED: { status: 503, message: 'The firewall refused the change' },
    POLICY_NOT_IN_FORCE: {
      status: 503,
      message: 'The stored network policy may not be in force',
    },
  },
  hookCodes: { start: ['POLICY_NOT_IN_FORCE'] },
  procedures: {
    imps: {
      policy: procedure(IMP_READ).input(ImpRefInputSchema).output(EgressPolicySchema),

      setPolicy: procedure(IMP_WRITE)
        .input(z.strictObject({ name: ImpRefSchema, policy: EgressPolicyInputSchema }))
        .output(PolicyAnswerSchema),
    },

    // list shows the caller's imps only
    networks: {
      list: procedure({
        ...COMMON,
        access: { scope: 'read', on: 'any' },
        onClaimedImp: 'names no imp',
      })
        .input(NoInputSchema)
        .output(z.array(NetworkSchema)),

      create: procedure(HOST_WRITE).input(NameInputSchema).output(NetworkSchema),

      remove: procedure(HOST_WRITE).input(NameInputSchema).output(EmptySchema),

      join: procedure(IMP_WRITE).input(MemberInputSchema).output(NetworkJoinSchema),

      warnings: procedure(IMP_READ).input(ImpRefInputSchema).output(z.array(z.string())),

      // an imp that is moving can still leave a network
      leave: procedure({ ...IMP_WRITE, onClaimedImp: 'answers' })
        .input(MemberInputSchema)
        .output(NetworkSchema),
    },
  },
} as const satisfies PublicPart;
