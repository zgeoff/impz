import {
  EmptySchema,
  GrantFilterInputSchema,
  GrantSchema,
  GrantScopeInputSchema,
  ImpRefInputSchema,
  ImpRefSchema,
  NoInputSchema,
  SecretAddSchema,
  SecretAddedSchema,
  SecretNameSchema,
  SecretSchema,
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

const GRANT_READ = {
  ...COMMON,
  access: { scope: 'read', on: 'imp', fields: ['name'] },
  onClaimedImp: 'answers',
} as const;

const GRANT_ACCESS = {
  scope: 'manage',
  on: 'grant',
  fields: ['name'],
  secretField: 'secret',
} as const;

const SECRET_WRITE = {
  ...COMMON,
  access: { scope: 'manage', on: 'host' },
  canRepeat: false,
  onClaimedImp: 'names no imp',
} as const;

const SecretInputSchema = z.strictObject({ name: SecretNameSchema });

export const PUBLIC = {
  procedures: {
    // secrets belong to the host: a grant hands one to an imp, so a token
    // limited to some imps could grant itself any secret
    secrets: {
      add: procedure(SECRET_WRITE).input(SecretAddSchema).output(SecretAddedSchema),

      list: procedure({ ...SECRET_WRITE, access: { scope: 'read', on: 'any' }, canRepeat: true })
        .input(NoInputSchema)
        .output(z.array(SecretSchema)),

      refresh: procedure(SECRET_WRITE).input(SecretInputSchema).output(SecretSchema),

      remove: procedure(SECRET_WRITE).input(SecretInputSchema).output(EmptySchema),
    },

    grants: {
      add: procedure({ ...COMMON, access: GRANT_ACCESS, onClaimedImp: 'refused' })
        .input(
          z.strictObject({
            name: ImpRefSchema,
            secret: SecretNameSchema,

            // null clears the grant's filter; left out keeps it
            filter: GrantFilterInputSchema.nullable().optional(),

            // fails with CONFLICT when the secret's generation differs
            generation: z.string().optional(),

            // required for a github-app secret and refused for every other kind; granting again
            // replaces the old scope
            scope: GrantScopeInputSchema.optional(),
          }),
        )
        .output(EmptySchema),

      // a grant can be taken from an imp that is moving
      remove: procedure({ ...COMMON, access: GRANT_ACCESS, onClaimedImp: 'answers' })
        .input(z.strictObject({ name: ImpRefSchema, secret: SecretNameSchema }))
        .output(EmptySchema),

      // the names alone, for a caller that needs no filter or scope
      listNames: procedure(GRANT_READ).input(ImpRefInputSchema).output(z.array(SecretNameSchema)),

      list: procedure(GRANT_READ).input(ImpRefInputSchema).output(z.array(GrantSchema)),
    },
  },
} as const satisfies PublicPart;
