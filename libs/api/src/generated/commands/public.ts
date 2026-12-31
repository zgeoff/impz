import {
  FileContentSchema,
  FilePathSchema,
  ImpRefInputSchema,
  ImpRefSchema,
  procedure,
} from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import * as z from 'zod';

const EXEC = { on: 'imp', scope: 'exec', fields: ['name'] } as const;

// Keep the published error types alongside the refusals that Access and hooks add.
const COMMAND_REFUSALS = [
  'AGENT_OUTDATED',
  'CHECKPOINT_BUDGET_EXCEEDED',
  'CONFLICT',
  'INVALID_RESUME',
  'INVALID_STATE',
  'MINT_FAILED',
  'PRECONDITION_FAILED',
] as const;

const FILE = {
  access: EXEC,
  refusals: ['BAD_REQUEST', ...COMMAND_REFUSALS],
  may: ['start'],
  answersWithin: null,
  whenCallerLeaves: 'goes on',
  canRepeat: true,
  onClaimedImp: 'refused',
} as const;

export const PUBLIC = {
  procedures: {
    exec: {
      ticket: procedure({
        access: { ...EXEC, audit: 'refusals' },
        refusals: [...COMMAND_REFUSALS, 'DISK_FULL', 'RAM_BUDGET_EXCEEDED'],
        answersWithin: null,
        whenCallerLeaves: 'ends',
        canRepeat: false,
        onClaimedImp: 'answers',
      })
        .input(ImpRefInputSchema)
        .output(
          z.object({ ticket: z.string(), expiresAt: z.date(), impId: z.string().optional() }),
        ),
    },
    files: {
      write: procedure(FILE)
        .input(
          z.strictObject({ name: ImpRefSchema, path: FilePathSchema, content: FileContentSchema }),
        )
        .output(z.object({ path: z.string() })),
      remove: procedure(FILE)
        .input(z.strictObject({ name: ImpRefSchema, path: FilePathSchema }))
        .output(z.object({ removed: z.boolean() })),
    },
  },
} as const satisfies PublicPart;
