import { GuestArchSchema } from '@impz/api';
import * as z from 'zod';
import { GuestLinkSchema } from '../../drivers/network/guest-link-schema';

// the kind of the durable operation that boots a VM
export const BOOT_KIND = 'vm.boot';

// An older daemon must park the child too. Its ordinary boot may relaunch a vanished VM.
export const RESTORE_BOOT_KIND = 'vm.restore-boot';

// The parent keeps this record even if an older daemon prunes a completed child.
export const BootChildSchema = z.object({
  childId: z.string(),
  record: z.object({ vmId: z.string() }),
});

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

  // The lease that the boot attaches its VM to, which each step reads again by this ID. A boot
  // stored before leases named none, and its steps read the lease by slot and imp.
  leaseId: z.string().nullable().default(null),

  // the lease's link when the boot began, kept so a stored boot still parses; the steps read the
  // link from the lease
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
