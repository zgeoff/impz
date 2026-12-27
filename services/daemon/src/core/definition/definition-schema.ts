import * as z from 'zod';
import { HasNoProtoKey } from './has-no-proto-key';

const LabelsSchema = HasNoProtoKey.pipe(z.record(z.string(), z.string()));
const PortsSchema = HasNoProtoKey.pipe(z.record(z.string(), z.number()));
const ColdBootSchema = z.strictObject({ bootID: z.string(), atMs: z.number(), cause: z.string() });

export const DefinitionSchema = z.object({
  name: z.string(),
  project: z.string().nullable(),
  owner: z.strictObject({ iss: z.string(), sub: z.string() }).nullable(),
  labels: LabelsSchema,
  imageName: z.string(),
  imageDigest: z.string(),
  vcpus: z.number(),
  memoryMib: z.number(),
  maxMemoryMib: z.number(),
  cpuLimit: z.number().nullable(),
  cpuWeight: z.number(),
  diskBytes: z.number(),
  httpPort: z.number(),
  servicePorts: PortsSchema,
  isBackedUp: z.boolean(),
  needsNewIdentity: z.boolean(),
  needsDiskGrow: z.boolean(),
  coldBoots: z.array(ColdBootSchema),
});
