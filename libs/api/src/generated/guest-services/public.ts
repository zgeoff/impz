import {
  ImpRefInputSchema,
  ImpRefSchema,
  PortSchema,
  SERVICE_LOG_MAX_LINES,
  ServiceDefSchema,
  ServiceListSchema,
  ServiceLogSchema,
  ServiceNameSchema,
  procedure,
} from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import { asyncIteratorObject } from '@orpc/contract';
import * as z from 'zod';

const READ = { on: 'imp', scope: 'read', fields: ['name'] } as const;
const EXEC = { ...READ, scope: 'exec' } as const;

const CHANGE = {
  access: EXEC,
  refusals: ['AGENT_OUTDATED', 'BAD_REQUEST', 'INVALID_STATE'],
  may: ['start'],
  answersWithin: null,
  whenCallerLeaves: 'goes on',
  canRepeat: false,
  onClaimedImp: 'refused',
} as const;

const NAME = z.strictObject({ name: ImpRefSchema, service: ServiceNameSchema });
const EMPTY = z.object({});

export const PUBLIC = {
  errors: {
    NAME_RESERVED: { status: 409, message: 'The service address is reserved.' },
  },
  procedures: {
    services: {
      list: procedure({
        access: READ,
        refusals: ['INVALID_STATE'],
        answersWithin: null,
        whenCallerLeaves: 'ends',
        canRepeat: true,
        onClaimedImp: 'refused',
      })
        .input(ImpRefInputSchema)
        .output(ServiceListSchema),
      add: procedure({
        ...CHANGE,
        refusals: [...CHANGE.refusals, 'CONFLICT', 'NAME_RESERVED'],
      })
        .input(
          z.strictObject({
            name: ImpRefSchema,
            service: ServiceDefSchema,
            port: PortSchema.optional(),
            replace: z.boolean().optional(),
          }),
        )
        .output(EMPTY),
      remove: procedure(CHANGE).input(NAME).output(EMPTY),
      restart: procedure(CHANGE).input(NAME).output(EMPTY),
      logs: procedure({ ...CHANGE, whenCallerLeaves: 'ends', canRepeat: true })
        .input(
          z.strictObject({
            name: ImpRefSchema,
            service: ServiceNameSchema.optional(),
            lines: z.int().min(0).max(SERVICE_LOG_MAX_LINES).optional(),
            follow: z.boolean().optional(),
          }),
        )
        .output(asyncIteratorObject(ServiceLogSchema)),
    },
  },
} as const satisfies PublicPart;
