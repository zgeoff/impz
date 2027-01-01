import * as z from 'zod';
import { CpuLimitSchema } from './cpu-limit-schema';
import { CpuWeightSchema } from './cpu-weight-schema';
import { EgressPolicyInputSchema } from './egress-policy-schema';
import { LabelsSchema } from './labels-schema';
import { NameSchema } from './name-schema';
import { MAX_CREATE_NETWORKS } from './network-schema';
import { PortSchema } from './port-schema';
import { ProjectNameSchema } from './project-name-schema';
import { VcpusSchema } from './vcpus-schema';

export const ImpCreateInputSchema = z.strictObject({
  name: NameSchema.optional(),

  // the project the imp sits in; a name is free per project
  project: ProjectNameSchema.optional(),
  labels: LabelsSchema.optional(),
  image: NameSchema.optional(),
  vcpus: VcpusSchema.optional(),
  memoryMib: z.int().min(128).optional(),

  maxMemoryMib: z.int().min(128).optional(),

  diskMib: z.int().min(1024).optional(),

  httpPort: PortSchema.optional(),

  policy: EgressPolicyInputSchema.optional(),

  cpuLimit: CpuLimitSchema.nullable().optional(),
  cpuWeight: CpuWeightSchema.optional(),

  networks: z.array(NameSchema).max(MAX_CREATE_NETWORKS).optional(),

  backup: z.boolean().optional(),

  // A create with a key that names an earlier create of the same caller answers as that one does,
  // and makes no second imp. impd keeps a key for 24 hours after its operation ends.
  retryKey: z.string().min(1).max(128).optional(),
});
