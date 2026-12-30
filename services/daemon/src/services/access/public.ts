import {
  ApiCallSchema,
  EmptySchema,
  GrantableUpdateSchema,
  IdentitySchema,
  ImageRefPrefixSchema,
  ImpRefSchema,
  NameInputSchema,
  NameSchema,
  NewTokenSchema,
  NoInputSchema,
  SecretNameSchema,
  SshKeySchema,
  SshPublicKeySchema,
  TokenSchema,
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

const TOKEN_READ = {
  refusals: REFUSALS,
  answersWithin: null,

  // The database reads finish after the client disconnects.
  whenCallerLeaves: 'goes on',
  canRepeat: true,
  onClaimedImp: 'names no imp',
} as const;

const ADMIN = { scope: 'manage', on: 'host' } as const;

const TOKEN_WRITE = {
  ...TOKEN_READ,
  access: ADMIN,
  canRepeat: false,
} as const;

// A record parse drops an own `__proto__` key before it can be checked.
const GenerationsSchema = z
  .custom<Record<string, string>>(
    (generations) =>
      typeof generations !== 'object' ||
      generations === null ||
      !Object.hasOwn(generations, '__proto__'),
    'a generations key may not be __proto__',
  )
  .pipe(z.record(SecretNameSchema, z.string()));

export const PUBLIC = {
  procedures: {
    tokens: {
      list: procedure({ ...TOKEN_READ, access: ADMIN })
        .input(NoInputSchema)
        .output(z.array(TokenSchema)),
      create: procedure(TOKEN_WRITE)
        .input(NewTokenSchema)
        .output(z.object({ token: TokenSchema, secret: z.string() })),

      // A retry without generation pins can bind a replacement secret.
      update: procedure(TOKEN_WRITE)
        .input(
          z
            .strictObject({
              name: NameSchema,
              grantable: GrantableUpdateSchema.optional(),
              imageRefPrefix: ImageRefPrefixSchema.nullable().optional(),
              generations: GenerationsSchema.optional(),
            })
            .refine(
              (input) => input.grantable !== undefined || input.imageRefPrefix !== undefined,
              'must set grantable, imageRefPrefix or both',
            ),
        )
        .output(TokenSchema),
      remove: procedure(TOKEN_WRITE).input(NameInputSchema).output(EmptySchema),
      addKey: procedure(TOKEN_WRITE)
        .input(z.strictObject({ name: NameSchema, key: SshPublicKeySchema }))
        .output(SshKeySchema),
      removeKey: procedure(TOKEN_WRITE)
        .input(z.strictObject({ name: NameSchema, fingerprint: z.string() }))
        .output(EmptySchema),
      whoami: procedure({ ...TOKEN_READ, access: { scope: 'read', on: 'any' } })
        .input(NoInputSchema)
        .output(IdentitySchema),
    },
    audit: {
      calls: procedure({
        ...TOKEN_READ,
        access: { scope: 'read', on: 'any', filter: 'name', audit: false },
        onClaimedImp: 'answers',
      })
        .input(
          z.strictObject({
            name: ImpRefSchema.optional(),
            limit: z.int().min(1).max(1000).optional(),
          }),
        )
        .output(z.array(ApiCallSchema)),
    },
  },
} as const satisfies PublicPart;
