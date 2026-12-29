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

const FILE = {
  access: EXEC,
  refusals: ['AGENT_OUTDATED'],
  may: ['start'],
  answersWithin: { seconds: 120 },
  whenCallerLeaves: 'goes on',
  canRepeat: true,
  onClaimedImp: 'refused',
} as const;

export const PUBLIC = {
  procedures: {
    exec: {
      ticket: procedure({
        access: { ...EXEC, audit: 'refusals' },
        refusals: [],
        answersWithin: { seconds: 30 },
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
