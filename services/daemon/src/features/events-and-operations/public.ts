import { NoInputSchema, OperationSchema, procedure } from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import {
  EventCursorSchema,
  EventPageSchema,
  EventSnapshotSchema,
  ImpEventSchema,
} from '@impz/api/public/imp-event-schema';
import { asyncIteratorObject } from '@orpc/contract';
import * as z from 'zod';

// Each call names an operation or a place in the log, not an imp, so its handler checks the caller
// against the imp it finds.
const READ = {
  access: { on: 'any', scope: 'read' },
  refusals: [],
  answersWithin: null,
  whenCallerLeaves: 'ends',
  canRepeat: true,
  onClaimedImp: 'names no imp',
} as const;

const READ_ONE = { ...READ, refusals: ['NOT_FOUND'] } as const;
const OperationInputSchema = z.strictObject({ id: z.string().min(1).max(64) });
const LimitSchema = z.int().min(1).max(1000).optional();

export const PUBLIC = {
  procedures: {
    operations: {
      get: procedure(READ_ONE).input(OperationInputSchema).output(OperationSchema),

      // Open operations come first, newest first in each group.
      list: procedure(READ)
        .input(z.strictObject({ limit: LimitSchema }).optional())
        .output(z.array(OperationSchema)),

      // Returns the operation when it ends, when it moves past `revision`, or after 60 s
      wait: procedure(READ_ONE)
        .input(OperationInputSchema.extend({ revision: z.int().nonnegative().optional() }))
        .output(OperationSchema),

      // Asks for the end of the operation and returns it. The operation ends once the step that
      // runs now does, and what it made is removed first.
      cancel: procedure({
        ...READ_ONE,
        access: { on: 'any', scope: 'manage' },
        refusals: ['NOT_FOUND', 'TOO_LATE'],
        whenCallerLeaves: 'goes on',
      })
        .input(OperationInputSchema)
        .output(OperationSchema),
    },
    events: {
      snapshot: procedure({ ...READ, refusals: ['SERVICE_UNAVAILABLE'] })
        .input(NoInputSchema)
        .output(EventSnapshotSchema),
      stream: procedure(READ).input(EventCursorSchema).output(asyncIteratorObject(ImpEventSchema)),
      list: procedure(READ)
        .input(EventCursorSchema.extend({ limit: LimitSchema }))
        .output(EventPageSchema),
    },
  },
} as const satisfies PublicPart;
