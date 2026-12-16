import { isRecord } from '@zgeoff/std';
import * as z from 'zod';

// the kind of the durable operation that wakes a VM
export const WAKE_KIND = 'vm.wake';

// the kind of the durable operation that wakes a VM and gives its guest a new identity: the wake's
// steps, then the claim
export const CLAIM_WAKE_KIND = 'vm.claim-wake';

// the kind of the durable operation that restores a boot template into a new imp: the claim wake's
// steps, with a template's parked agent in place of a wake's
export const TEMPLATE_RESTORE_KIND = 'vm.template-restore';

// The identity that a claim wake gives its guest. The caller mints the claim ID and the machine ID
// (32 lower-case hex digits). The seed is drawn each time the step runs, which is safe because the
// agent answers a repeat of a claim ID with its first answer.
const ReidentifyClaimSchema = z.object({
  kind: z.literal('reidentify'),
  claimId: z.string(),
  hostname: z.string(),
  machineId: z.string(),
  isHostKeyReset: z.boolean(),
});

// The identity that a parked boot template takes. Its claim ID is the imp ID, and the step reads the
// address, the gateways and the MAC from the lease's link. The seed, the time and the disk's size
// are drawn when the claim is sent.
const TemplateClaimSchema = z.object({
  kind: z.literal('template'),
  hostname: z.string(),
  dns: z.array(z.string()),
  isIdentityReset: z.boolean(),
});

// A claim that an older impd stored names no kind, and it was a reidentify.
function addClaimKind(value: unknown): unknown {
  return isRecord(value) && !('kind' in value) ? { ...value, kind: 'reidentify' } : value;
}

const GuestClaimSchema = z.preprocess(
  addClaimKind,
  z.discriminatedUnion('kind', [ReidentifyClaimSchema, TemplateClaimSchema]),
);

export type GuestClaim = z.infer<typeof GuestClaimSchema>;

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
  // A boot template's files have no artifact of the imp's to hold, so its artifact ID is null.
  memory: z
    .object({ artifactId: z.string().nullable(), vmstate: z.string(), memFile: z.string() })
    .nullable()
    .default(null),
  expectedAgentVersion: z.string().nullable(),

  // the identity that the guest takes once it runs; null for a wake that keeps the one in its
  // memory
  claim: GuestClaimSchema.nullable().default(null),

  // The memory of a memory fork names the source's disk and socket. The launch holds an empty file
  // at that disk path, and the resume patches the root drive to the imp's own disk before the guest
  // runs. A wake of any other memory has none.
  fork: z.object({ sourceDiskPath: z.string() }).nullable().default(null),

  // The load names the imp's own socket, whatever the memory holds. Set for the first wake of memory
  // that arrived from a peer, so a snapshot's socket path never decides where impd reaches the agent.
  isVsockOverridden: z.boolean().default(false),

  // The placeholder drive that the jail holds at the path the boot template's snapshot names for
  // its drive. The restore patches the drive to the imp's own disk once it exists. A wake of any
  // other memory has none.
  template: z.object({ placeholderPath: z.string() }).nullable().default(null),
});

export type WakeParams = z.infer<typeof WakeParamsSchema>;

// What the last step leaves in the operation's result, for the caller that joined the wake
export const WakeResultSchema = z.object({
  firecrackerVersion: z.string(),
  agentVersion: z.string(),
  bootId: z.string().nullable(),

  // what a template's claimed agent reports about its boot, which the caller logs and acts on
  guestSteps: z.record(z.string(), z.number()).nullable().default(null),
  identityReset: z.string().nullable().default(null),
});

// What the step that waits for the guest leaves in its undo record when a claim follows: the claim
// step reads it for the boot ID that the guest had before, and for the versions of its result. A
// parked template has no boot ID yet.
export const SeenGuestSchema = z.object({
  firecrackerVersion: z.string(),
  agentVersion: z.string(),
  bootId: z.string().nullable(),
});
