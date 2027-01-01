import { HostKeySchema, ProjectNameSchema, TrustedHostNameSchema } from '@impz/api/public';
import * as z from 'zod';

const WAIT_MAX_S = 60;

// a host that this one trusts, by its issuer or by the name it is trusted under
export const MoveTargetSchema = z.union([HostKeySchema.shape.kid, TrustedHostNameSchema]);

// a move, or an imp by its ID, which stands for the newest move of it
export const MoveRefSchema = z.union([
  z.strictObject({ ticket: z.uuid() }),
  z.strictObject({ id: z.uuid() }),
]);

const WaitSchema = z.int().min(0).max(WAIT_MAX_S).optional();

export const MoveStatusInputSchema = z.union([
  z.strictObject({ ticket: z.uuid(), waitSeconds: WaitSchema }),
  z.strictObject({ id: z.uuid(), waitSeconds: WaitSchema }),
]);

const LeftSchema = z.object({ what: z.string(), why: z.string() });

export const MoveTicketSchema = z.object({
  ticket: z.uuid(),
  side: z.enum(['source', 'target']),

  // the other host, by the name it is trusted under, or by its issuer when it isn't any more
  peer: z.string(),
  imp: z.object({ id: z.uuid(), name: z.string(), project: ProjectNameSchema.nullable() }),
  phase: z.enum([
    'preparing',
    'offered',
    'moved',
    'removing',
    'removed',
    'aborted',
    'fetching',
    'asking',
    'here',
    'done',
    'dropping',
    'dropped',
  ]),
  isOpen: z.boolean(),

  // why the move was given up
  why: z.object({ code: z.string(), message: z.string() }).nullable(),

  // what stays behind, each with the reason
  left: z.array(LeftSchema).readonly(),
  changedAtMs: z.int(),
});
