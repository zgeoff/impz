import {
  EmptySchema,
  ImpRefInputSchema,
  ImpRefSchema,
  SessionLogDeleteInputSchema,
  SessionLogListInputSchema,
  SessionLogReadInputSchema,
  SessionLogReadSchema,
  SessionLogSchema,
  SessionNameSchema,
  SessionSchema,
  procedure,
} from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import * as z from 'zod';

const READ = {
  access: { on: 'imp', scope: 'read', fields: ['name'] },
  refusals: ['NOT_FOUND'],
  answersWithin: null,
  whenCallerLeaves: 'ends',
  canRepeat: true,
  onClaimedImp: 'answers',
} as const;

const EXEC = { ...READ.access, scope: 'exec' } as const;

export const PUBLIC = {
  impFields: { sessions: z.int().nonnegative().optional() },
  procedures: {
    sessions: {
      list: procedure(READ).input(ImpRefInputSchema).output(z.array(SessionSchema)),
      kill: procedure({
        ...READ,
        access: EXEC,
        whenCallerLeaves: 'goes on',
        may: ['start'],
        refusals: [
          'NOT_FOUND',
          'AGENT_OUTDATED',
          'CONFLICT',
          'DISK_FULL',
          'INVALID_STATE',
          'PRECONDITION_FAILED',
          'RAM_BUDGET_EXCEEDED',
        ],
        onClaimedImp: 'refused',
      })
        .input(z.strictObject({ name: ImpRefSchema, session: SessionNameSchema }))
        .output(EmptySchema),
      logs: procedure(READ).input(SessionLogListInputSchema).output(z.array(SessionLogSchema)),
      readLog: procedure({
        ...READ,
        access: EXEC,
        refusals: ['NOT_FOUND', 'INVALID_RESUME'],
      })
        .input(SessionLogReadInputSchema)
        .output(SessionLogReadSchema),
      removeLog: procedure({ ...READ, access: EXEC, whenCallerLeaves: 'goes on' })
        .input(SessionLogDeleteInputSchema)
        .output(z.object({ deleted: z.int().nonnegative() })),
    },
  },
} as const satisfies PublicPart;
