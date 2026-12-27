import * as z from 'zod';
import { partFields } from '../generated/public-parts';
import { PublicAuthSchema } from './exposure-schema';
import { FallbackSchema } from './fallback-schema';
import { LabelsSchema } from './labels-schema';
import { MoveStateSchema } from './move-status-schema';
import { NameSchema } from './name-schema';
import { PrincipalIdSchema } from './principal-id-schema';
import { ProjectNameSchema } from './project-name-schema';
import { SecretNameSchema } from './secret-schema';

export const ImpStateSchema = z.enum(['creating', 'running', 'sleeping', 'stopped', 'error']);

export type ImpState = z.infer<typeof ImpStateSchema>;

export const ImpKindSchema = z.enum(['user', 'builder']);

export type ImpKind = z.infer<typeof ImpKindSchema>;

const OutdatedPartSchema = z.enum(['firecracker', 'kernel', 'agent', 'impd', 'ipv6']);

export type OutdatedPart = z.infer<typeof OutdatedPartSchema>;

const ImpResourcesSchema = z.object({
  wakeCount: z.int().nonnegative(),
  awakeMs: z.int().nonnegative(),

  sample: z
    .object({
      measuredAt: z.date(),
      since: z.date(),

      cpuPercent: z.number().nonnegative().optional(),

      cpuThrottledMs: z.int().nonnegative(),

      // Counted from the guest's side: rx is what it received, tx what it sent.
      netRxBytes: z.int().nonnegative(),
      netTxBytes: z.int().nonnegative(),
    })
    .optional(),
});

const ImpBaseSchema = z.object({
  canExec: z.boolean().optional(),
  missing: z.array(z.string()).readonly().optional(),
  id: z.string(),
  name: NameSchema,

  // absent for an imp with no project
  project: ProjectNameSchema.optional(),

  // absent for an imp with no labels, and from an impd that predates labels
  labels: LabelsSchema.optional(),

  // absent for an imp with no owner, and from an impd that predates owners
  owner: PrincipalIdSchema.optional(),
  image: NameSchema,
  state: ImpStateSchema,

  kind: ImpKindSchema.optional(),
  vcpus: z.int().positive(),
  memoryMib: z.int().positive(),

  maxMemoryMib: z.int().positive().optional(),

  pluggedMib: z.int().nonnegative().optional(),

  backup: z.boolean().optional(),

  diskMib: z.int().positive(),

  diskUsage: z
    .object({
      exclusiveBytes: z.int().nonnegative(),
      sharedBytes: z.int().nonnegative(),
      measuredAt: z.date(),

      isPartial: z.boolean(),
      isUpperBound: z.boolean(),
    })
    .optional(),
  ip: z.ipv4(),
  slot: z.int().nonnegative(),
  port: z.int().positive(),
  httpPort: z.int().positive(),
  url: z.url(),

  public: z.object({ auth: PublicAuthSchema }).optional(),
  createdAt: z.date(),
  lastActiveAt: z.date(),

  lastRequestAt: z.date().optional(),

  ramMib: z.int().nonnegative().optional(),

  rssMib: z.int().nonnegative().optional(),
  sleptAt: z.date().optional(),

  holdUntil: z.date().optional(),

  error: z.string().optional(),

  sessions: z.int().nonnegative().optional(),

  coldBootReason: z.string().optional(),

  fallback: FallbackSchema.optional(),

  agentSilentSince: z.date().optional(),
});

const remainingFields = {
  outdated: z.array(OutdatedPartSchema).readonly().optional(),

  cpu: z.object({ limit: z.number().positive().nullable(), weight: z.int() }).optional(),
  resources: ImpResourcesSchema.optional(),

  move: MoveStateSchema.optional(),
};

export const LegacyImpSchema = ImpBaseSchema.extend(remainingFields);

// The compatibility check compares the generated schemas line by line. Keep
// the original position of inner when the service declares it.
const innerField = Object.fromEntries(
  Object.entries(partFields).filter(([key]) => key === 'inner'),
);

export const ImpSchema = ImpBaseSchema.extend({ ...innerField, ...remainingFields, ...partFields });

export type Imp = z.infer<typeof ImpSchema>;

/* @internal */
export const GrantNotCopiedReasonSchema = z.enum(['not-grantable', 'clash', 'no-secret']);

/* @internal */
export const GrantNotCopiedSchema = z.object({
  secret: SecretNameSchema,
  reason: GrantNotCopiedReasonSchema,
});

export type GrantNotCopied = z.infer<typeof GrantNotCopiedSchema>;

export const ForkResultSchema = ImpSchema.extend({
  grantsNotCopied: z.array(GrantNotCopiedSchema).readonly().optional(),

  grantsError: z.string().optional(),
});

export type ForkResult = z.infer<typeof ForkResultSchema>;

export const UpdateResultSchema = ImpSchema.extend({
  // set when the update gave a public imp another host label and impd could not write the public
  // DNS record of the new label yet
  warning: z.string().optional(),
});

export type UpdateResult = z.infer<typeof UpdateResultSchema>;
