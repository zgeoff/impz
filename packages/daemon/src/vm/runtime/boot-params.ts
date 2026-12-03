import { GuestArchSchema } from '@impz/api';
import * as z from 'zod';
import { GuestLinkSchema } from '../../platform/db/guest-link-schema';

// the kind of the durable operation that boots a VM
export const BOOT_KIND = 'vm.boot';

// What a boot's steps need to rebuild the launch plan after a restart. Every field is JSON: the
// steps make the cgroup and the jail from it, and no live object sits here.
export const BootParamsSchema = z.object({
  vmId: z.string(),
  impId: z.string(),
  slot: z.number(),
  cpu: z.object({ limit: z.number().nullable(), weight: z.number() }),
  memoryMib: z.number(),
  jailUid: z.number().nullable(),
  readOnlyFiles: z.array(z.string()),
  purpose: z.literal('boot'),
  arch: GuestArchSchema,
  kernelPath: z.string(),
  systemDrivePath: z.string(),
  hostname: z.string(),
  vcpus: z.number(),
  maxMemoryMib: z.number(),
  hugePages: z.enum(['None', '2M', 'Transparent']).nullable(),
  dns: z.array(z.string()),
  isIdentityReset: z.boolean(),

  // a boot stored before the link carries none, and its guest is on its slot's host tap link
  link: GuestLinkSchema.nullable().default(null),
});

export type BootParams = z.infer<typeof BootParamsSchema>;

// What the last step leaves in the operation's result, for the caller that joined the boot
export const BootResultSchema = z.object({
  firecrackerVersion: z.string(),
  agentVersion: z.string(),
  bootId: z.string().nullable(),
  guestSteps: z.record(z.string(), z.number()).nullable(),
  identityReset: z.string().nullable(),
});
