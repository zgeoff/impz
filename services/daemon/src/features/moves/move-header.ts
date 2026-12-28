import {
  ColdBootCauseSchema,
  GrantFilterSchema,
  GuestArchSchema,
  ImageSourceSchema,
  LabelsSchema,
  NameSchema,
  PrincipalIdSchema,
  ProjectNameSchema,
  SystemDriveSchema,
  WarmMoveSchema,
  isProjectImpName,
} from '@impz/api';
import * as z from 'zod';
import { CheckpointIdentitySchema } from '../../platform/db/checkpoint-identity-schema';
import { ServicePortsSchema } from '../../platform/db/service-ports-schema';
import { GuestLinkSchema } from '../../platform/guest-link-schema';
import { ScopedGrantSchema } from '../../platform/secrets/scoped-grant-schema';
import { SnapshotMetaSchema } from '../../vm/sleep/snapshot-meta';
import { VmIdentitySchema } from '../../vm/sleep/vm-identity';

const CpuSchema = z.object({ limit: z.number().positive().nullable(), weight: z.int() }).readonly();

const EgressSchema = z
  .object({ mode: z.string(), allow: z.array(z.string()).readonly() })
  .readonly();

const CheckpointSchema = z
  .object({
    label: z.string().nullable(),
    createdAt: z.coerce.date(),
    identity: CheckpointIdentitySchema,
    diskBytes: z.int().positive(),
  })
  .readonly();

const MovedBootSchema = z
  .object({ bootId: z.uuid(), cause: ColdBootCauseSchema, at: z.iso.datetime() })
  .readonly();

const MAX_MOVED_LEASES = 1024;
const MAX_LEASE_REMAINING_MS = 100 * 365 * 24 * 60 * 60 * 1000;
const LeaseOwnerTextSchema = z.string().min(1).max(256);

const MovedLeaseOwnerSchema = z.object({
  principal: LeaseOwnerTextSchema,
  label: z
    .string()
    .regex(
      /^[\w.:-]{1,64}$/u,
      'must be 1–64 letters, digits, dots, underscores, colons or hyphens',
    ),
  display: LeaseOwnerTextSchema,
});

// The target ends a lease the time it had left after reading the header, so
// the two hosts' clocks need not agree.
const MovedLeaseSchema = MovedLeaseOwnerSchema.extend({
  remainingMs: z.int().nonnegative().max(MAX_LEASE_REMAINING_MS).nullable(),
  createdAt: z.coerce.date(),
}).readonly();

const FilteredGrantSchema = z.object({ secret: z.string(), filter: GrantFilterSchema }).readonly();

const ImpSchema = z
  .object({
    // The id names the target's datasets and paths, so only a UUID passes.
    id: z.uuid(),
    name: NameSchema,

    // Optional, so a source that predates it lands the imp with the image's digest.
    clonedDigest: z.string().optional(),
    vcpus: z.int().positive(),
    memoryMib: z.int().positive(),
    maxMemoryMib: z.int().positive().optional(),
    httpPort: z.int().positive(),
    diskBytes: z.int().positive(),
    cpu: CpuSchema,
    egress: EgressSchema,
    grants: z.array(z.string()).readonly(),

    // Kept apart from the plain grants, so a target that predates filters
    // drops them rather than grant the whole host.
    filteredGrants: z.array(FilteredGrantSchema).readonly().default([]),

    // A list of its own, so a target that predates scopes drops a scoped grant rather than grant
    // the whole installation. The reader takes fields it doesn't know, as the header is stored data,
    // but skips a grant whose scope holds one.
    scopedGrants: z.array(ScopedGrantSchema).readonly().default([]),

    // true from 9.0.0, whose grants and filteredGrants hold no grant of a github-app secret. A
    // restore refuses a github-app secret in those lists whatever the flag says, because they hold
    // no owner; it is still written for an older impd, which grants every repo when it is false.
    grantsScoped: z.boolean().default(false),
    isIdentityResetPending: z.boolean(),
    isDiskGrowPending: z.boolean().default(false),
    isBackedUp: z.boolean().default(true),

    // Optional, so a source that predates owners lands the imp with none.
    owner: PrincipalIdSchema.nullable().optional(),
    project: ProjectNameSchema.nullable().optional(),
    labels: LabelsSchema.optional(),

    // Optional, so a source that predates service addresses lands the imp with none.
    servicePorts: ServicePortsSchema.optional(),

    coldBoots: z.array(MovedBootSchema).max(4).readonly().default([]),
    leases: z.array(MovedLeaseSchema).max(MAX_MOVED_LEASES).readonly().optional(),
  })
  .refine(
    (imp) => imp.project === undefined || imp.project === null || isProjectImpName(imp.name),
    {
      error: 'a name in a project is 3 or more characters with no doubled hyphen',
      path: ['name'],
    },
  )
  .readonly();

const StreamStepSchema = z
  .object({
    checkpoint: z.int().nonnegative().nullable(),
    dataset: z.int().nonnegative(),
    base: z.int().nonnegative().nullable(),
  })
  .readonly();

const HeldAnswerSchema = z
  .object({
    names: z.array(z.string()).readonly(),

    // an address that the receiver writes into its nft sets, so only an IP address passes
    address: z.union([z.ipv4(), z.ipv6()]),
    ttlS: z.int().positive(),
  })
  .readonly();

const WarmSchema = z
  .object({
    move: WarmMoveSchema,
    meta: SnapshotMetaSchema.extend({ systemDrive: SystemDriveSchema }),
    vm: VmIdentitySchema.nullable(),
    isDriveIncluded: z.boolean(),

    // the inside link that the guest's memory holds; a sender from before it sends none
    link: GuestLinkSchema.nullable().default(null),
    answers: z.array(HeldAnswerSchema).readonly(),
  })
  .readonly();

export const MoveHeaderSchema = z
  .object({
    // 2 when the warm part carries a link that a target from before it would drop
    version: z.literal([1, 2]),
    imp: ImpSchema,
    image: z.object({
      name: z.string(),
      ref: z.string(),
      digest: z.string(),
      receivedDigest: z.string().nullable().default(null),
      sizeBytes: z.int().nonnegative(),
      source: ImageSourceSchema,
      sourceImp: z.string().nullable(),

      // a sender from before guest architectures held x86_64 images only
      arch: GuestArchSchema.default('x86_64'),
      isIncluded: z.boolean(),
    }),

    checkpoints: z.array(CheckpointSchema).readonly(),
    streams: z.array(StreamStepSchema).readonly().nullable(),
    warm: WarmSchema.nullable().default(null),
  })
  .readonly();

export type MoveHeader = z.infer<typeof MoveHeaderSchema>;

// The annotation of a set's index that holds the header of the imp it carries, as the JSON that a
// stream sends in its first frame
export const MOVE_HEADER_ANNOTATION = 'dev.impz.move.header';
