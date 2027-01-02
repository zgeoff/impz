import {
  ColdBootsSchema,
  CpuLimitSchema,
  CpuWeightSchema,
  ImpAddressSchema,
  ImpCreateInputSchema,
  ImpIDSchema,
  ImpRefInputSchema,
  ImpRefSchema,
  LabelsSchema,
  NoInputSchema,
  PortSchema,
  ProjectNameSchema,
  VcpusSchema,
  WaitSecondsSchema,
  buildChangedSchema,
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
const WAITS = { waitSeconds: WaitSecondsSchema } as const;
const ForceInputSchema = ImpRefInputSchema.extend({ force: z.boolean().optional(), ...WAITS });
const ChangedImpSchema = buildChangedSchema(ImpSchema);

const AddressListSchema = z.object({
  addresses: z.array(ImpAddressSchema).readonly(),

  // the parts of impd whose addresses it could not read in time
  missing: z.array(z.string()).readonly().optional(),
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
      // Answers once the imp is recorded, and impd goes on with the disk and the boot. With
      // `waitSeconds` it waits for the imp to run.
      create: procedure({
        ...READ,
        access: { on: 'create', scope: 'manage' },
        refusals: [...REFUSALS, 'BAD_REQUEST', 'FILES_MISSING', 'POLICY_NOT_IN_FORCE'],
        canRepeat: 'with a key',
        onClaimedImp: 'names no imp',
      })
        .input(ImpCreateInputSchema.extend(WAITS))
        .output(ChangedImpSchema),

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

      // These six answer once their work is stored, and impd goes on with it. With `waitSeconds` they
      // wait for its end.
      remove: procedure(MANAGE)
        .input(ImpRefInputSchema.extend({ id: ImpIDSchema.optional(), ...WAITS }))
        .output(buildChangedSchema(z.null())),
      start: procedure(START).input(ImpRefInputSchema.extend(WAITS)).output(ChangedImpSchema),
      stop: procedure(STOP).input(ForceInputSchema).output(ChangedImpSchema),
      sleep: procedure(STOP).input(ForceInputSchema).output(ChangedImpSchema),

      wake: procedure(START)
        .input(ImpRefInputSchema.extend({ restartError: z.boolean().optional(), ...WAITS }))
        .output(ChangedImpSchema),

      // a bigger disk spends the host's disk budget, as a create does
      resizeDisk: procedure({ ...MANAGE, refusals: [...REFUSALS, 'BAD_REQUEST', 'VM_ALIVE'] })
        .input(z.strictObject({ name: ImpRefSchema, diskMib: z.int().min(1024), ...WAITS }))
        .output(ChangedImpSchema),

      url: procedure(READ).input(ImpRefInputSchema).output(AddressListSchema),

      // A CPU limit or weight takes from, or gives back to, the other imps. A new HTTP port moves the
      // URL to another service, and a new project to the host label of that project. A change of
      // settings alone has no operation.
      update: procedure({ ...MANAGE, refusals: [...REFUSALS, 'BAD_REQUEST'] })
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
            ...WAITS,
          }),
        )
        .output(buildChangedSchema(UpdateResultSchema)),
    },
  },
} as const satisfies PublicPart;
