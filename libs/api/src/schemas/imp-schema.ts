import * as z from 'zod';
import { partFields } from '../generated/part-fields';
import { ImpStateSchema } from './imp-state-schema';
import { LabelsSchema } from './labels-schema';
import { NameSchema } from './name-schema';
import { PrincipalIdSchema } from './principal-id-schema';
import { ProjectNameSchema } from './project-name-schema';

export { ImpStateSchema } from './imp-state-schema';
export type { ImpState } from './imp-state-schema';
export const ImpKindSchema = z.enum(['user', 'builder']);

export type ImpKind = z.infer<typeof ImpKindSchema>;

const OutdatedPartSchema = z.enum(['firecracker', 'kernel', 'agent', 'impd', 'ipv6']);

export type OutdatedPart = z.infer<typeof OutdatedPartSchema>;

const ImpActionSchema = z.enum(['use', 'start', 'sleep', 'stop', 'update', 'copy', 'remove']);

export type ImpAction = z.infer<typeof ImpActionSchema>;

const ImpFieldsBeforeSessions = {
  canExec: z.boolean().optional(),

  // what the caller may ask of the imp now; absent where an imp is shown to no caller, as in an
  // event
  allowedActions: z.array(ImpActionSchema).readonly().optional(),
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
  createdAt: z.date(),
  lastActiveAt: z.date(),

  lastRequestAt: z.date().optional(),

  ramMib: z.int().nonnegative().optional(),

  rssMib: z.int().nonnegative().optional(),
  sleptAt: z.date().optional(),

  holdUntil: z.date().optional(),

  error: z.string().optional(),
};

const ImpFieldsAfterSessions = {
  // why the last boot of a running imp was cold
  coldBootReason: z.string().optional(),

  // why the next wake of a sleeping imp will be a cold boot
  nextBootReason: z.string().optional(),

  outdated: z.array(OutdatedPartSchema).readonly().optional(),

  cpu: z.object({ limit: z.number().positive().nullable(), weight: z.int() }).optional(),
};

export const LegacyImpSchema = z.object({
  ...ImpFieldsBeforeSessions,
  ...ImpFieldsAfterSessions,
});

const partFieldSchemas: z.ZodRawShape = partFields;
const sessions = partFieldSchemas['sessions'];

export const ImpSchema = z
  .object({
    ...ImpFieldsBeforeSessions,
    ...(sessions === undefined ? {} : { sessions }),
    ...ImpFieldsAfterSessions,
  })
  .extend(partFields);

export type Imp = z.infer<typeof ImpSchema>;

export const UpdateResultSchema = ImpSchema.extend({
  // Set when impd could not apply saved CPU settings to the running VM or write the new public
  // DNS record.
  warning: z.string().optional(),
});

export type UpdateResult = z.infer<typeof UpdateResultSchema>;
