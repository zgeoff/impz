import {
  GuestArchSchema,
  ImageSourceSchema,
  ImpIDSchema,
  LabelsSchema,
  NameSchema,
  PortSchema,
  PrincipalIdSchema,
  ProjectNameSchema,
  ServiceNameSchema,
  isProjectImpName,
} from '@impz/api';
import * as z from 'zod';
import { FilteredGrantSchema } from './filtered-grant-schema';
import { SavedImpIDSchema } from './saved-imp-id-schema';
import { ScopedGrantSchema } from './scoped-grant-schema';
import { TreePathSchema } from './tree-path-schema';

// a manifest with no disk size comes from a release whose disks were all 32 GiB sparse files
const LEGACY_DISK_BYTES = 32 * 1024 ** 3;
const IdentitySchema = z.strictObject({ origin: ImpIDSchema, wasPending: z.boolean() }).readonly();

const ManifestCheckpointSchema = z
  .object({
    id: z.string(),
    label: z.string().nullable(),
    createdAt: z.coerce.date(),
    disk: TreePathSchema,

    // one that can't be read counts as none
    identity: z
      .unknown()
      .transform((value) => IdentitySchema.safeParse(value).data)
      .optional(),
    diskBytes: z.int().positive().default(LEGACY_DISK_BYTES),
    usedBytes: z.int().nonnegative().optional(),
  })
  .readonly();

const ManifestImpSchema = z
  .object({
    id: SavedImpIDSchema,
    name: NameSchema,
    imageDigest: z.string(),

    // Optional, so a manifest from before it restores with the image's digest.
    clonedDigest: z.string().optional(),

    // The name of an image the host held no copy of, set in place of an image digest: the imp
    // restores with its whole disk and no image.
    absentImageName: z.string().optional(),
    vcpus: z.int(),
    memoryMib: z.int(),
    maxMemoryMib: z.int().nullable().optional(),
    httpPort: z.int(),
    state: z.string(),
    synced: z.boolean(),

    dir: TreePathSchema,
    disk: TreePathSchema,

    diskBytes: z.int().positive().default(LEGACY_DISK_BYTES),
    usedBytes: z.int().nonnegative().optional(),
    egressPolicy: z.string().default('open'),
    egressAllow: z.array(z.string()).readonly().default([]),
    grants: z.array(z.string()).readonly().default([]),

    // Kept apart from the plain grants, so an impd that predates filters
    // restores none of them rather than grant the whole host.
    filteredGrants: z.array(FilteredGrantSchema).readonly().default([]),

    // A list of its own, so an impd that predates scopes restores no scoped grant rather than
    // grant the whole installation. The reader takes fields it doesn't know, as a manifest is stored
    // data, but skips a grant whose filter or scope holds one.
    scopedGrants: z.array(ScopedGrantSchema).readonly().default([]),

    // true from 9.0.0, whose grants and filteredGrants hold no grant of a github-app secret. A
    // restore refuses a github-app secret in those lists whatever the flag says, because they hold
    // no owner; it is still written for an older impd, which grants every repo when it is false.
    grantsScoped: z.boolean().default(false),
    identityResetPending: z.boolean().default(false),

    // a manifest from before owners restores an imp with none
    owner: PrincipalIdSchema.nullable().default(null),
    project: ProjectNameSchema.nullable().default(null),
    labels: LabelsSchema.default({}),
    servicePorts: z.record(ServiceNameSchema, PortSchema).readonly().default({}),
    networks: z.array(z.string()).readonly().default([]),

    // a manifest from before these restores an imp with no limit, the default weight and no report
    // that it was public
    cpuLimit: z.number().positive().nullable().default(null),
    cpuWeight: z.int().positive().default(100),
    isPublic: z.boolean().default(false),

    checkpoints: z.array(ManifestCheckpointSchema).readonly(),
  })
  .refine((imp) => imp.project === null || isProjectImpName(imp.name), {
    error: 'a name in a project is 3 or more characters with no doubled hyphen',
    path: ['name'],
  })
  .readonly();

const ManifestImageSchema = z
  .object({
    name: z.string(),
    ref: z.string(),
    digest: z.string(),
    source: ImageSourceSchema.default('oci'),

    // a manifest from before guest architectures holds x86_64 images only
    arch: GuestArchSchema.default('x86_64'),
    sizeBytes: z.int(),

    dir: TreePathSchema,
  })
  .readonly();

// A manifest from before an excluded imp recorded its ID and project holds neither.
const ManifestExcludedSchema = z
  .object({
    id: z.string().nullable().default(null),
    project: z.string().nullable().default(null),
    name: z.string(),
    reason: z.string(),
  })
  .readonly();

// Version 1, which releases up to 9.0.0-rc.16 wrote. impd reads it for good and writes it no more.
export const LegacyManifestSchema = z
  .object({
    version: z.literal(1),
    runId: z.string(),
    createdAt: z.coerce.date(),
    imps: z.array(ManifestImpSchema).readonly(),
    excluded: z.array(ManifestExcludedSchema).readonly().default([]),
    images: z.array(ManifestImageSchema).readonly(),
    database: z
      .object({ file: TreePathSchema, sizeBytes: z.int().nonnegative() })
      .readonly()
      .nullable()
      .default(null),
  })
  .readonly();

export type LegacyManifest = z.infer<typeof LegacyManifestSchema>;

export type LegacyImp = z.infer<typeof ManifestImpSchema>;
