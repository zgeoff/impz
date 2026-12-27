import * as z from 'zod';

const ColdBootSchema = z.object({ bootID: z.string(), atMs: z.number(), cause: z.string() });

export const DefinitionSchema = z.object({
  name: z.string(),
  project: z.string().nullable(),
  owner: z.object({ iss: z.string(), sub: z.string() }).nullable(),
  labels: z.record(z.string(), z.string()),
  imageName: z.string(),
  imageDigest: z.string(),
  vcpus: z.number(),
  memoryMib: z.number(),
  maxMemoryMib: z.number(),
  cpuLimit: z.number().nullable(),
  cpuWeight: z.number(),
  diskBytes: z.number(),
  httpPort: z.number(),
  servicePorts: z.record(z.string(), z.number()),
  isBackedUp: z.boolean(),
  needsNewIdentity: z.boolean(),
  needsDiskGrow: z.boolean(),
  coldBoots: z.array(ColdBootSchema),
});
