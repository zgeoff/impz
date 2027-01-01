import {
  ImageSchema,
  ImpRefSchema,
  NameSchema,
  WaitSecondsSchema,
  buildChangedSchema,
  procedure,
} from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import * as z from 'zod';

export const PUBLIC = {
  errors: {
    NOT_BACKED_UP: { status: 412, message: 'The imp is left out of backups' },
  },
  procedures: {
    templates: {
      // The caller must manage the host as well, where the image goes.
      create: procedure({
        access: { on: 'imp', scope: 'manage', fields: ['imp'], isCopied: true },
        refusals: [
          'BAD_REQUEST',
          'CONFLICT',
          'DISK_FULL',
          'FREEZE_LOST',
          'INVALID_STATE',
          'NOT_BACKED_UP',
          'NOT_FOUND',
        ],
        may: ['start'],
        answersWithin: { hours: 1 },
        whenCallerLeaves: 'goes on',
        canRepeat: true,
        onClaimedImp: 'refused',
      })
        .input(
          z.strictObject({ imp: ImpRefSchema, name: NameSchema, waitSeconds: WaitSecondsSchema }),
        )
        .output(buildChangedSchema(ImageSchema)),
    },
  },
} as const satisfies PublicPart;
