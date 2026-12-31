import {
  EmptySchema,
  NameSchema,
  NoInputSchema,
  OAuthClientReferenceSchema,
  OAuthClientSchema,
  OAuthEnrollmentSchema,
  OAuthGrantSchema,
  OAuthPasskeySchema,
  RedirectUrisSchema,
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

const OPEN = {
  access: { on: 'none' },
  refusals: [...REFUSALS, 'FORBIDDEN', 'UNAUTHORIZED'],
  answersWithin: null,
  whenCallerLeaves: 'goes on',
  canRepeat: true,
  onClaimedImp: 'names no imp',
} as const;

const MANAGE = {
  ...OPEN,
  access: { scope: 'manage', on: 'host' },
  refusals: REFUSALS,
} as const;

export const PUBLIC = {
  procedures: {
    auth: {
      client: {
        list: procedure(MANAGE).input(NoInputSchema).output(z.array(OAuthClientSchema)),
        add: procedure({ ...MANAGE, canRepeat: false })
          .input(z.strictObject({ name: NameSchema, redirectUris: RedirectUrisSchema }))
          .output(OAuthClientSchema),

        // client: a client ID, or a name that only one client holds
        update: procedure(MANAGE)
          .input(
            z.strictObject({
              client: OAuthClientReferenceSchema,
              redirectUris: RedirectUrisSchema,
            }),
          )
          .output(OAuthClientSchema),
        remove: procedure(MANAGE)
          .input(z.strictObject({ client: OAuthClientReferenceSchema }))
          .output(EmptySchema),
      },
      grant: {
        list: procedure(MANAGE).input(NoInputSchema).output(z.array(OAuthGrantSchema)),
        remove: procedure(MANAGE)
          .input(z.strictObject({ id: z.string().min(1).max(64) }))
          .output(EmptySchema),
      },

      // The owner's passkeys, which approve each sign-in on the consent page.
      passkey: {
        list: procedure(MANAGE).input(NoInputSchema).output(z.array(OAuthPasskeySchema)),
        enroll: procedure({ ...MANAGE, canRepeat: false })
          .input(NoInputSchema)
          .output(OAuthEnrollmentSchema),
        remove: procedure(MANAGE)
          .input(z.strictObject({ id: z.string().min(1).max(512) }))
          .output(EmptySchema),

        // every passkey, and each sign-in in progress
        reset: procedure(MANAGE).input(NoInputSchema).output(EmptySchema),
      },
      login: procedure({ ...OPEN, canRepeat: false })
        .input(z.strictObject({ token: z.string() }))
        .output(EmptySchema),
      logout: procedure(OPEN).input(NoInputSchema).output(EmptySchema),
    },
  },
} as const satisfies PublicPart;
