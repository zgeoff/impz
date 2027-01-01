import {
  CheckpointDetailSchema,
  CheckpointLabelSchema,
  CheckpointRefSchema,
  CheckpointSchema,
  EmptySchema,
  ImpRefInputSchema,
  ImpRefSchema,
  KeptCheckpointSchema,
  NoInputSchema,
  WaitSecondsSchema,
  buildChangedSchema,
  procedure,
} from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import { ImpSchema } from '@impz/api/public/imp-schema';
import * as z from 'zod';

const LIST = {
  access: { on: 'imp', scope: 'read', fields: ['name'] },
  refusals: [],
  answersWithin: null,
  whenCallerLeaves: 'ends',
  canRepeat: true,
  onClaimedImp: 'answers',
} as const;

const CHANGE = {
  access: { on: 'imp', scope: 'manage', fields: ['name'] },
  refusals: [],
  answersWithin: null,
  whenCallerLeaves: 'goes on',
  canRepeat: true,
  onClaimedImp: 'refused',
} as const;

const NAMED = z.strictObject({ name: ImpRefSchema, checkpoint: CheckpointRefSchema });

export const PUBLIC = {
  procedures: {
    checkpoints: {
      create: procedure({
        ...CHANGE,
        refusals: [
          'AGENT_OUTDATED',
          'BAD_REQUEST',
          'CHECKPOINT_BUDGET_EXCEEDED',
          'CONFLICT',
          'FREEZE_LOST',
          'INVALID_STATE',
          'PRECONDITION_FAILED',
        ],
        may: ['start'],
        canRepeat: false,
      })
        .input(
          z.strictObject({
            name: ImpRefSchema,
            label: CheckpointLabelSchema.optional(),
            waitSeconds: WaitSecondsSchema,
          }),
        )
        .output(buildChangedSchema(CheckpointSchema)),
      list: procedure(LIST).input(ImpRefInputSchema).output(z.array(CheckpointSchema)),

      // both answer once their work is stored, or at its end with `waitSeconds`
      restore: procedure({
        ...CHANGE,
        refusals: ['DISK_FULL', 'FILES_MISSING', 'INVALID_STATE', 'VM_ALIVE'],
        canRepeat: false,
      })
        .input(NAMED.extend({ waitSeconds: WaitSecondsSchema }))
        .output(buildChangedSchema(ImpSchema)),

      // done when it answers, so it has no operation
      remove: procedure(CHANGE).input(NAMED).output(buildChangedSchema(z.null())),

      // A pin keeps a checkpoint after its imp is removed. A caller who doesn't manage the host
      // drops only its own pin.
      pin: procedure(CHANGE).input(NAMED).output(EmptySchema),
      unpin: procedure(CHANGE).input(NAMED).output(EmptySchema),

      listDetails: procedure(LIST).input(ImpRefInputSchema).output(z.array(CheckpointDetailSchema)),

      // the checkpoints that only pins keep
      listKept: procedure({
        ...LIST,
        access: { on: 'host', scope: 'read' },
        onClaimedImp: 'names no imp',
      })
        .input(NoInputSchema)
        .output(z.array(KeptCheckpointSchema)),
      unpinKept: procedure({
        ...CHANGE,
        access: { on: 'host', scope: 'manage' },
        refusals: ['NOT_FOUND'],
        onClaimedImp: 'names no imp',
      })
        .input(z.strictObject({ checkpoint: CheckpointRefSchema }))
        .output(EmptySchema),
    },
  },
} as const satisfies PublicPart;
