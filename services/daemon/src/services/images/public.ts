import {
  EmptySchema,
  ImageAddInputSchema,
  ImageOpEventSchema,
  ImageSchema,
  NameInputSchema,
  NameSchema,
  NoInputSchema,
  procedure,
} from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import { asyncIteratorObject } from '@orpc/contract';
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

// an image is the host's, but a token for some imps may add, pin and unpin one under its own names
// from the registry path it was given
const ADD = {
  access: { scope: 'manage', on: 'image' },
  refusals: [...REFUSALS, 'BAD_REQUEST', 'POLICY_NOT_IN_FORCE'],
  answersWithin: { hours: 6 },
  whenCallerLeaves: 'ends',
  canRepeat: true,
  onClaimedImp: 'names no imp',
} as const;

const PIN = {
  ...ADD,
  refusals: REFUSALS,
  access: { ...ADD.access, held: true },
  answersWithin: null,
  whenCallerLeaves: 'goes on',
} as const;

const HOST_WRITE = { ...PIN, access: { scope: 'manage', on: 'host' } } as const;

export const PUBLIC = {
  procedures: {
    images: {
      list: procedure({ ...HOST_WRITE, access: { scope: 'read', on: 'any' } })
        .input(NoInputSchema)
        .output(z.array(ImageSchema)),

      add: procedure(ADD).input(ImageAddInputSchema).output(ImageSchema),

      addStream: procedure({
        ...ADD,
        access: { ...ADD.access, audit: 'refusals' },
        answersWithin: null,
      })
        .input(ImageAddInputSchema)
        .output(asyncIteratorObject(ImageOpEventSchema)),

      remove: procedure(HOST_WRITE).input(NameInputSchema).output(EmptySchema),
      pin: procedure(PIN).input(NameInputSchema).output(ImageSchema),
      unpin: procedure(PIN).input(NameInputSchema).output(ImageSchema),

      // sets an alias, or moves it when it exists
      alias: procedure({ ...HOST_WRITE, refusals: [...REFUSALS, 'BAD_REQUEST'] })
        .input(
          z.strictObject({
            alias: NameSchema,
            image: NameSchema,

            // true fails with CONFLICT when the alias exists
            create: z.boolean().optional(),
          }),
        )
        .output(ImageSchema),

      unalias: procedure(HOST_WRITE)
        .input(z.strictObject({ alias: NameSchema }))
        .output(EmptySchema),
    },
  },
} as const satisfies PublicPart;
