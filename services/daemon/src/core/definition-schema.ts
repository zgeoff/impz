import { ColdBootsSchema } from '@impz/api';
import * as z from 'zod';

// What an imp is: the one list of its fields. What it is doing, such as its state, isn't here.
export const DefinitionSchema = z.strictObject({
  name: z.string(),
  project: z.string().nullable(),
  labels: z.record(z.string(), z.string()),
  owner: z.strictObject({ iss: z.string(), sub: z.string() }).nullable(),
  imageName: z.string(),
  imageDigest: z.string(),
  vcpus: z.int(),
  memoryMib: z.int(),
  maxMemoryMib: z.int(),
  cpuLimit: z.number().nullable(),
  cpuWeight: z.number(),
  diskBytes: z.int(),
  httpPort: z.int(),
  servicePorts: z.record(z.string(), z.int()),
  isBackedUp: z.boolean(),
  needsNewIdentity: z.boolean(),
  needsDiskGrow: z.boolean(),
  coldBoots: ColdBootsSchema,
});

export type Definition = Readonly<z.infer<typeof DefinitionSchema>>;
