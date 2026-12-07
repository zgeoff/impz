import * as z from 'zod';

// the kind of the durable operation that wakes a VM
export const WAKE_KIND = 'vm.wake';

// What a wake's steps need to rebuild the launch plan after a restart. Every field is JSON: the
// steps make the cgroup and the jail from it, and no live object sits here.
export const WakeParamsSchema = z.object({
  vmId: z.string(),
  impId: z.string(),
  slot: z.number(),

  // The lease that the wake attaches its VM to, which each step reads again by this ID. A wake
  // stored before leases named none, and its steps read the lease by slot and imp.
  leaseId: z.string().nullable().default(null),
  cpu: z.object({ limit: z.number().nullable(), weight: z.number() }),
  memoryMib: z.number(),
  jailUid: z.number().nullable(),
  readOnlyFiles: z.array(z.string()),
  hugePages: z.enum(['None', '2M', 'Transparent']).nullable(),

  // The memory that this wake restores. A wake that an older impd queued names none, because it
  // named the memory by its creation time: its recovery undoes the wake and loads nothing.
  memory: z
    .object({ artifactId: z.string(), vmstate: z.string(), memFile: z.string() })
    .nullable()
    .default(null),
  expectedAgentVersion: z.string().nullable(),
});

export type WakeParams = z.infer<typeof WakeParamsSchema>;

// What the last step leaves in the operation's result, for the caller that joined the wake
export const WakeResultSchema = z.object({
  firecrackerVersion: z.string(),
  agentVersion: z.string(),
  bootId: z.string().nullable(),
});
