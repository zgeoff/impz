import {
  ColdBootsSchema,
  CpuLimitSchema,
  CpuWeightSchema,
  EmptySchema,
  ImpCreateInputSchema,
  ImpIDSchema,
  ImpRefInputSchema,
  ImpRefSchema,
  LabelsSchema,
  NoInputSchema,
  OperationSchema,
  PortSchema,
  ProjectNameSchema,
  VcpusSchema,
  procedure,
} from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import { ImpSchema, UpdateResultSchema } from '@impz/api/public/imp-schema';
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

const ON_IMP = { on: 'imp', fields: ['name'] } as const;

const READ = {
  access: { ...ON_IMP, scope: 'read' },
  refusals: REFUSALS,
  answersWithin: null,
  whenCallerLeaves: 'goes on',
  canRepeat: true,
  onClaimedImp: 'answers',
} as const;

const MANAGE = {
  ...READ,
  access: { ...ON_IMP, scope: 'manage' },
  onClaimedImp: 'refused',
} as const;

const USE = { ...MANAGE, access: { ...ON_IMP, scope: 'exec' } } as const;
const START = { ...USE, may: ['start'] } as const;
const STOP = { ...USE, may: ['stop'] } as const;
const ForceInputSchema = z.strictObject({ name: ImpRefSchema, force: z.boolean().optional() });

const ServiceUrlsSchema = z.object({
  name: z.string(),
  port: PortSchema,
  local: z.url(),
  https: z.url().nullable(),
});

const ExplainedSchema = z.object({
  // why it doesn't sleep; null for an imp that isn't running
  awake: z.object({ because: z.string(), message: z.string() }).nullable(),

  // what anyone else who wants the imp is told; null while nobody claims it
  claimed: z.object({ code: z.string(), message: z.string() }).nullable(),

  // the work on the imp that failed halfway and waits for somebody; null without any
  parked: z.object({ operationID: z.string(), why: z.string() }).nullable(),

  // newest first; impd keeps them for as long as the imp lives
  lastColdBoots: ColdBootsSchema,

  // why a sleeping imp can't wake with its memory; empty when it can
  nextBootIsCold: z.array(z.string()).readonly(),
});

export const PUBLIC = {
  procedures: {
    imps: {
      // returns once the imp is recorded, and impd goes on with the disk and the boot
      create: procedure({
        ...READ,
        access: { on: 'create', scope: 'manage' },
        refusals: [...REFUSALS, 'FILES_MISSING'],
        canRepeat: 'with a key',
        onClaimedImp: 'names no imp',
      })
        .input(ImpCreateInputSchema)
        .output(OperationSchema),

      list: procedure({
        ...READ,
        access: { on: 'any', scope: 'read' },
        onClaimedImp: 'names no imp',
      })
        .input(NoInputSchema)
        .output(z.array(ImpSchema)),

      get: procedure(READ).input(ImpRefInputSchema).output('imp'),

      // why an imp is awake, why it booted cold, and whether its next boot is cold
      explain: procedure(READ).input(ImpRefInputSchema).output(ExplainedSchema),

      remove: procedure(MANAGE)
        .input(z.strictObject({ name: ImpRefSchema, id: ImpIDSchema.optional() }))
        .output(EmptySchema),

      start: procedure(START).input(ImpRefInputSchema).output('imp'),
      stop: procedure(STOP).input(ForceInputSchema).output('imp'),
      sleep: procedure(STOP).input(ForceInputSchema).output('imp'),

      wake: procedure(START)
        .input(z.strictObject({ name: ImpRefSchema, restartError: z.boolean().optional() }))
        .output('imp'),

      // a bigger disk spends the host's disk budget, as a create does
      resizeDisk: procedure({ ...MANAGE, refusals: [...REFUSALS, 'VM_ALIVE'] })
        .input(z.strictObject({ name: ImpRefSchema, diskMib: z.int().min(1024) }))
        .output('imp'),

      url: procedure(READ)
        .input(ImpRefInputSchema)
        .output(
          z.object({
            local: z.url(),
            https: z.url().nullable(),

            public: z.url().nullable(),

            service: z.url().nullable(),
            tailnet: z.url().nullable(),

            // the address of each service that has a port, by service name; absent from an impd
            // that predates them
            services: z.array(ServiceUrlsSchema).readonly().optional(),
          }),
        ),

      // a CPU limit or weight takes from, or gives back to, the other imps, and
      // a new HTTP port moves the imp's URL to another service, and a new project moves it to the
      // host label of that project
      update: procedure(MANAGE)
        .input(
          z.strictObject({
            name: ImpRefSchema,
            cpuLimit: CpuLimitSchema.nullable().optional(),
            cpuWeight: CpuWeightSchema.optional(),
            vcpus: VcpusSchema.optional(),
            httpPort: PortSchema.optional(),

            // null takes the imp out of its project, and a project that is left out stays
            project: ProjectNameSchema.nullable().optional(),

            // replaces the whole set; labels that are left out stay
            labels: LabelsSchema.optional(),
          }),
        )
        .output(UpdateResultSchema),
    },
  },
} as const satisfies PublicPart;
