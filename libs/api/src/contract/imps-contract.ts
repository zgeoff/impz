import * as z from 'zod';
import { CheckpointRefSchema } from '../schemas/checkpoint-ref-schema';
import { CpuLimitSchema } from '../schemas/cpu-limit-schema';
import { CpuWeightSchema } from '../schemas/cpu-weight-schema';
import { EgressPolicyInputSchema, EgressPolicySchema } from '../schemas/egress-policy-schema';
import { EmptySchema } from '../schemas/empty-schema';
import { ExposeInputSchema, ExposeResultSchema } from '../schemas/exposure-schema';
import { ImpCreateInputSchema } from '../schemas/imp-create-input-schema';
import { ImpIDSchema } from '../schemas/imp-id-schema';
import { ImpRefInputSchema } from '../schemas/imp-ref-input-schema';
import { ImpRefSchema } from '../schemas/imp-ref-schema';
import { ForkResultSchema, ImpSchema, UpdateResultSchema } from '../schemas/imp-schema';
import { LabelsSchema } from '../schemas/labels-schema';
import { NameSchema } from '../schemas/name-schema';
import { OperationSchema } from '../schemas/operation-schema';
import { PortSchema } from '../schemas/port-schema';
import { ProjectNameSchema } from '../schemas/project-name-schema';
import { VcpusSchema } from '../schemas/vcpus-schema';
import { ACCESS } from './access';
import { accessMeta } from './access-meta';
import { contractBase as base, stopContractBase } from './contract-base';
import { IMP_ERRORS, POLICY_ERRORS } from './imp-errors';

const ForceInputSchema = z.strictObject({ name: ImpRefSchema, force: z.boolean().optional() });

const ServiceUrlsSchema = z.object({
  name: z.string(),
  port: PortSchema,
  local: z.url(),
  https: z.url().nullable(),
});

export const impsContract = {
  // returns once the imp is recorded, and impd goes on with the disk and the boot
  create: base
    .errors({ FILES_MISSING: IMP_ERRORS.FILES_MISSING })
    .meta(ACCESS.manageImp)
    .input(ImpCreateInputSchema)
    .output(OperationSchema),

  list: base
    .meta(ACCESS.readAny)
    .input(z.strictObject({ builders: z.boolean().optional() }).optional())
    .output(z.array(ImpSchema)),

  get: base.meta(ACCESS.readImp).input(ImpRefInputSchema).output(ImpSchema),

  remove: base
    .meta(ACCESS.manageImp)
    .input(z.strictObject({ name: ImpRefSchema, id: ImpIDSchema.optional() }))
    .output(EmptySchema),

  start: base.meta(ACCESS.execImp).input(ImpRefInputSchema).output(ImpSchema),

  stop: stopContractBase
    .errors({ VM_ALIVE: IMP_ERRORS.VM_ALIVE })
    .meta(ACCESS.execImp)
    .input(ForceInputSchema)
    .output(ImpSchema),

  sleep: stopContractBase.meta(ACCESS.execImp).input(ForceInputSchema).output(ImpSchema),

  wake: base
    .meta(ACCESS.execImp)
    .input(z.strictObject({ name: ImpRefSchema, restartError: z.boolean().optional() }))
    .output(ImpSchema),

  // a bigger disk spends the host's disk budget, as a create does
  resizeDisk: base
    .errors({ VM_ALIVE: IMP_ERRORS.VM_ALIVE })
    .meta(ACCESS.manageImp)
    .input(z.strictObject({ name: ImpRefSchema, diskMib: z.int().min(1024) }))
    .output(ImpSchema),

  url: base
    .meta(ACCESS.readImp)
    .input(ImpRefInputSchema)
    .output(
      z.object({
        local: z.url(),
        https: z.url().nullable(),

        public: z.url().nullable(),

        service: z.url().nullable(),
        tailnet: z.url().nullable(),

        // the address of each service that has a port, by service name; absent from an impd that
        // predates them
        services: z.array(ServiceUrlsSchema).readonly().optional(),
      }),
    ),

  policy: base.meta(ACCESS.readImp).input(ImpRefInputSchema).output(EgressPolicySchema),

  setPolicy: base
    .errors(POLICY_ERRORS)
    .meta(ACCESS.manageImp)
    .input(z.strictObject({ name: ImpRefSchema, policy: EgressPolicyInputSchema }))
    .output(EgressPolicySchema),

  // a caller publishes only an imp it may manage, so the grants that reach an
  // imp also decide who reaches it from the internet
  expose: base.meta(ACCESS.manageImp).input(ExposeInputSchema).output(ExposeResultSchema),

  unexpose: base.meta(ACCESS.manageImp).input(ImpRefInputSchema).output(ImpSchema),

  fork: base
    .meta(
      accessMeta({
        access: { scope: 'manage', on: 'imp', fields: ['source', 'name'], noGrantable: true },
      }),
    )
    .input(
      z.strictObject({
        source: ImpRefSchema,
        name: NameSchema,

        // the source's project and labels when left out; null puts the fork in no project
        project: ProjectNameSchema.nullable().optional(),
        labels: LabelsSchema.optional(),
        checkpoint: CheckpointRefSchema.optional(),

        // also copies the memory of a running source, so the fork wakes with its processes running
        memory: z.boolean().default(false),
      }),
    )
    .output(ForkResultSchema),

  // a CPU limit or weight takes from, or gives back to, the other imps, and
  // a new HTTP port moves the imp's URL to another service, and a new project moves it to the host
  // label of that project
  update: base
    .meta(ACCESS.manageImp)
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
};
