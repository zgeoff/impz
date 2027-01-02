import {
  CheckpointRefSchema,
  ImpRefSchema,
  LabelsSchema,
  NameSchema,
  ProjectNameSchema,
  WaitSecondsSchema,
  buildChangedSchema,
  procedure,
} from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import { ForkResultSchema } from '@impz/api/public/fork-result-schema';
import * as z from 'zod';

export const PUBLIC = {
  flags: { memoryForks: 'does not advertise memory forks' },
  procedures: {
    imps: {
      fork: procedure({
        access: { on: 'imp', scope: 'manage', fields: ['source', 'name'], isCopied: true },
        refusals: [
          'AGENT_OUTDATED',
          'BAD_REQUEST',
          'CONFLICT',
          'DISK_FULL',
          'FILES_MISSING',
          'FREEZE_LOST',
          'INVALID_STATE',
          'NOT_FOUND',
          'PRECONDITION_FAILED',
        ],
        may: ['start'],
        answersWithin: { hours: 1 },
        whenCallerLeaves: 'goes on',
        canRepeat: false,
        onClaimedImp: 'refused',
      })
        .input(
          z.strictObject({
            source: ImpRefSchema,
            name: NameSchema,

            // the source's project and labels when left out; null puts the fork in no project
            project: ProjectNameSchema.nullable().optional(),
            labels: LabelsSchema.optional(),
            checkpoint: CheckpointRefSchema.optional(),

            // also copies the memory of a running source, so the fork wakes with its processes
            // running
            memory: z.boolean().default(false),
            waitSeconds: WaitSecondsSchema,
          }),
        )

        // once the source is copied, as the operation is the create of the fork
        .output(buildChangedSchema(ForkResultSchema)),
    },
  },
} as const satisfies PublicPart;
