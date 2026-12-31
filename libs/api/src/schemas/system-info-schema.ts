import * as z from 'zod';
import { partFlagSchemas } from '../generated/part-flag-schemas';
import { GuestArchSchema } from './guest-arch-schema';
import { IdentityIssuerSchema } from './identity-trust-document-schema';

const CountSchema = z.int().nonnegative();

const FailedNameSchema = z
  .object({ imp: z.string(), service: z.string(), error: z.string() })
  .readonly();

const TailnetNamesSchema = z.object({
  live: CountSchema,
  failed: z.array(FailedNameSchema).readonly(),
});

const BootStatusSchema = z.object({
  coldBoots: CountSchema,
  outdated: z.object({
    firecracker: CountSchema,
    kernel: CountSchema,
    agent: CountSchema,

    ipv6: CountSchema.optional(),
  }),
});

const PassStatusSchema = z.object({
  isOk: z.boolean(),
  error: z.string().nullable(),
  at: z.date(),
});

const BindFailureSchema = z.object({ address: z.string(), error: z.string() });

const HttpsInfoSchema = z.object({
  domain: z.string(),
  apiHost: z.string(),
  dnsToken: PassStatusSchema.nullable(),

  // a null nextTryAt with an error means that the next pass, at most ten minutes away, tries again
  certificate: z.object({
    expiresAt: z.date().nullable(),
    lastError: z.string().nullable(),
    nextTryAt: z.date().nullable(),
  }),

  // the DNS records of the API host and the wildcard; null until the first pass over them
  records: PassStatusSchema.omit({ at: true }).nullable(),

  // the addresses, each with its port, that impd can't bind; it tries again every 30 seconds
  notListening: z.array(BindFailureSchema).readonly(),
});

const PublicInfoSchema = z.object({
  ip: z.ipv4(),
  imps: CountSchema,

  // the DNS records of the public imps: how many point at the host, why the last pass over them
  // failed, and when the next one runs
  records: z.object({ live: CountSchema, error: z.string().nullable(), nextAt: z.date() }),
});

const SystemFeaturesSchema = z.object({
  ...partFlagSchemas,
  sessionOffsets: z.boolean(),

  grantableTokens: z.boolean().optional(),
  secretRebind: z.boolean().optional(),

  tokenUpdate: z.boolean().optional(),

  tokenImageAdd: z.boolean().optional(),

  databaseCopy: z.boolean().optional(),

  imageOpStream: z.boolean().optional(),

  imageBuilds: z.boolean().optional(),

  execRequire: z.boolean().optional(),

  oauthGrants: z.boolean().optional(),

  secretFilesGc: z.boolean().optional(),

  sessionLog: z.boolean().optional(),

  publicEgress: z.boolean().optional(),

  oauthSecrets: z.boolean().optional(),

  // An impd without this drops a rule's `upstream` unread and sends the
  // credential to https://<host>.
  secretUpstream: z.boolean().optional(),

  secretPresets: z.boolean().optional(),

  // An impd without this drops a create's `backup` unread and backs the imp up.
  backupOptOut: z.boolean().optional(),

  brokerRefusals: z.boolean().optional(),

  // An impd without this drops a grant's `filter` unread and grants the whole
  // host.
  grantFilters: z.boolean().optional(),

  readOnlyFiles: z.boolean().optional(),

  // An impd without this drops an exec's `dropSysAdmin` unread and runs the
  // command with CAP_SYS_ADMIN.
  execDropSysAdmin: z.boolean().optional(),

  guestScratch: z.boolean().optional(),

  imagePins: z.boolean().optional(),

  // An impd without this has no image alias or unalias call.
  imageAliases: z.boolean().optional(),

  buildContextUpload: z.boolean().optional(),

  // An impd without this drops a destroy's `id` unread and destroys whatever
  // imp holds the name.
  destroyIdCheck: z.boolean().optional(),

  // True on an impd that reads a rule's `identity` and has an issuer. An impd
  // without it drops the field unread and sends the guest's own header.
  secretIdentity: z.boolean().optional(),

  // An impd without this drops the stream's cursor unread and starts each stream with a snapshot.
  eventCursor: z.boolean().optional(),

  // An impd without this sends no `generation` on a secret or `staleGrantable` on a token, drops
  // `generation` on `grants.add`, `generations` on `tokens.update` and `create` on `images.alias`
  // unread, and rejects `filter: null` on `grants.add`.
  secretGenerations: z.boolean().optional(),

  // An impd without this drops `grants` on `tokens.create` unread, and sends none on a token.
  tokenGrants: z.boolean().optional(),

  // An impd without this has no `hosts` calls.
  hostTrust: z.boolean().optional(),

  // An impd without this signs no move request, checks none, and takes a move ticket with no
  // issuer.
  signedMoves: z.boolean().optional(),

  // An impd with this on takes `moves.send` with `{ name, to }`, where `to` is the issuer of a
  // trusted host, and moves the imp over a set in one call.
  moveSets: z.boolean().optional(),

  // An impd without this drops `project` and `labels` on `imps.create` and `imps.fork`, and on
  // `imps.update`, unread, so the call makes or changes an imp with no project or labels.
  projects: z.boolean().optional(),

  // An impd without this refuses the `github-app` secret kind.
  githubAppSecrets: z.boolean().optional(),

  // An impd without this drops `scope` on `grants.add` and `permissions` on `secrets.add` unread,
  // and grants the whole installation.
  grantScopes: z.boolean().optional(),

  // An impd without this takes no `isGrantsKept` on `hosts.trust`, and restores no grant of an imp
  // that arrives over a set.
  trustGrants: z.boolean().optional(),
});

const GuestInfoSchema = z.object({
  scratchDir: z.string(),
  isClearedOnBoot: z.boolean(),
});

const HostInfoSchema = z.object({
  kernel: z.string(),
  cpuModel: z.string(),
  isNested: z.boolean(),
  hugePages: z.enum(['off', '2M']),
  hugePool: z.object({ totalMib: CountSchema, freeMib: CountSchema }).nullable(),
  bootTemplates: CountSchema.nullable(),
});

const BadPartSchema = z.object({
  part: z.literal('disk'),
  problem: z.enum(['missing', 'unreadable']),
});

const BadArtifactSchema = z.object({
  id: z.string(),
  kind: z.enum([
    'image',
    'template',
    'checkpoint',
    'sleep',
    'boot-template',
    'move-disk',
    'system-drive',
    'checkpoint-history',
  ]),

  // an image's or template's name tag, a checkpoint's label in its imp's scope, else null
  name: z.string().nullable(),

  parts: z.array(BadPartSchema).readonly(),
});

export type BadArtifact = z.infer<typeof BadArtifactSchema>;

const ArtifactFilesSchema = z.object({
  // the oldest first, by creation time and then ID; at most 50
  bad: z.array(BadArtifactSchema).readonly(),

  // every bad artifact, past the 50 too
  badCount: z.int().nonnegative(),
});

export type ArtifactFiles = z.infer<typeof ArtifactFilesSchema>;

const FailedPortSchema = z
  .object({ port: z.int().positive(), imp: z.string(), error: z.string() })
  .readonly();

export type FailedPort = z.infer<typeof FailedPortSchema>;

const ProxyInfoSchema = z.object({
  // Each imp's own port that impd can't listen on, as when another program holds it. impd tries
  // again every 30 seconds.
  failedPorts: z.array(FailedPortSchema),
});

// A fault that stays until somebody acts. Its code never changes, and its message names no imp.
const HostWarningSchema = z.object({
  code: z.string(),
  message: z.string(),

  // the parked operations it is about, for a caller who may read the host
  operations: z.array(z.string()).readonly().optional(),
});

export const SystemInfoSchema = z.object({
  missing: z.array(z.string()).readonly().optional(),
  version: z.string(),

  // an older impd leaves it out
  warnings: z.array(HostWarningSchema).readonly().optional(),

  ramBudgetMib: z.int().nonnegative(),

  ramUsedMib: z.int().nonnegative(),

  ramReservedMib: z.int().nonnegative(),

  ramCommittedMib: z.int().nonnegative(),

  // an older impd leaves it out
  ramPriorityKeptMib: z.int().nonnegative().optional(),

  ramSleepingMib: z.int().nonnegative().optional(),

  ramPrioritySleepingMib: z.int().nonnegative().optional(),

  awakeCount: z.int().nonnegative(),
  impCount: z.int().nonnegative(),

  sessionCount: z.int().nonnegative(),

  bootStatus: BootStatusSchema,
  firecrackerVersion: z.string().nullable(),

  // the architecture of the guests this host boots; an impd older than guest architectures leaves it
  // out, and boots only x86_64
  guestArch: GuestArchSchema.optional(),

  guestKernel: z.object({ version: z.string().nullable(), sha256: z.string() }),
  systemDrive: z.object({ sha256: z.string() }),

  guest: GuestInfoSchema.optional(),

  storage: z.object({
    backend: z.enum(['xfs', 'zfs']),
    usedBytes: z.int().nonnegative(),
    availableBytes: z.int().nonnegative(),

    reserveBytes: z.int().nonnegative(),
    pendingBytes: z.int().nonnegative(),
    isLow: z.boolean(),

    impDiskBytes: z.int().nonnegative(),
  }),
  tailscale: z.object({
    enabled: z.boolean(),
    state: z.string().nullable(),
    hostname: z.string().nullable(),
    ip: z.string().nullable(),
  }),

  // profitMib is the kernel's general_profit, which goes negative while KSM's
  // metadata outweighs what it merged.
  ksm: z
    .object({
      running: z.boolean(),
      sharedMib: CountSchema,
      profitMib: z.int(),
      zeroMib: CountSchema,
      headroomMib: CountSchema,

      unmergeable: CountSchema,
    })
    .nullable()
    .optional(),

  rebootReason: z.string().nullable().optional(),

  // Outside a private cgroup v2 namespace, CPU limits are kept but not applied.
  cpu: z.object({ hostCpus: z.int().positive(), limitsEnforced: z.boolean() }).optional(),

  defaults: z.object({ memoryMib: z.int().positive(), image: z.string().nullable() }).optional(),

  egress: z.object({ isEnforced: z.boolean() }).optional(),

  public: PublicInfoSchema.nullable().optional(),

  https: HttpsInfoSchema.nullable().optional(),

  features: SystemFeaturesSchema.optional(),

  // Left out while identity is off.
  identity: z.object({ issuer: IdentityIssuerSchema }).optional(),

  host: HostInfoSchema.optional(),

  // the ready artifacts whose disk file is missing or unreadable; an impd that predates the check
  // leaves it out
  artifacts: ArtifactFilesSchema.optional(),

  // an older impd leaves it out
  proxy: ProxyInfoSchema.optional(),

  // null while IMP_TAILNET_NAMES is off
  tailnetNames: TailnetNamesSchema.nullable().optional(),
});

export type SystemInfo = z.infer<typeof SystemInfoSchema>;

export const SystemFeaturesInfoSchema = z.object({
  version: z.string(),
  features: SystemFeaturesSchema,
});

export type SystemFeaturesInfo = z.infer<typeof SystemFeaturesInfoSchema>;

export const SYSTEM_FEATURES = SystemFeaturesSchema.required().parse(
  Object.fromEntries(
    SystemFeaturesSchema.keyof().options.map((name) => [
      name,
      !Object.hasOwn(partFlagSchemas, name),
    ]),
  ),
);
