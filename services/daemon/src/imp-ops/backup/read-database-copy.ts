import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  GithubAppConfigSchema,
  GrantFilterSchema,
  GrantScopeSchema,
  GuestArchSchema,
  ImageSourceSchema,
  LabelsSchema,
} from '@impz/api';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { exportImp } from '../../core/definition/export-imp';
import { toCopyFields } from '../../core/definition/to-copy-fields';
import type { CopyParts } from '../../core/definition/types';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { checkpointsCopyPart, parseCheckpointMeta } from '../../platform/db/checkpoint-record';
import { grantsCopyPart } from '../../platform/db/create-checked-grant';
import type { ImpDatabase } from '../../platform/db/open-database';
import { parseRepoPins } from '../../platform/db/parse-repo-pins';
import { pickCopyExposure } from '../../platform/db/pick-copy-exposure';
import { pickCopyPolicy } from '../../platform/db/read-egress-policy';
import { parseServicePorts } from '../../platform/db/service-ports-schema';
import { writeScrubbedCopy } from '../../platform/db/write-database-copy';

const CopyImpSchema = z.object({
  id: z.string(),
  name: z.string(),

  // null for an imp that came with its whole disk to a host that holds no copy of its image
  imageId: z.string().nullable(),
  imageName: z.string().nullable(),
  imageDigest: z.string(),
  state: z.string(),
  vcpus: z.int(),
  memoryMib: z.int(),
  maxMemoryMib: z.int().nullable(),
  httpPort: z.int(),
  egressPolicy: z.string(),
  diskBytes: z.int(),
  egressAllow: z.string(),
  backup: z.int(),
  ownerIss: z.string().nullable(),
  ownerSub: z.string().nullable(),
  project: z.string().nullable(),
  labels: z.string().transform((json) => LabelsSchema.parse(JSON.parse(json))),
  servicePorts: z.string().transform((json) => parseServicePorts(json)),
  cpuLimit: z.number().nullable(),
  cpuWeight: z.int(),
  exposure: z.string(),
});

const CopyGrantSchema = z.object({
  impId: z.string(),
  secretName: z.string(),
  filter: z
    .string()
    .nullable()
    .transform((json) => (json === null ? null : GrantFilterSchema.parse(JSON.parse(json)))),
  scope: z
    .string()
    .nullable()
    .transform((json) => (json === null ? null : GrantScopeSchema.parse(JSON.parse(json)))),
  repoPins: z
    .string()
    .nullable()
    .transform((json) => parseRepoPins(json)),
});

// The binding of a github-app secret, which a restore compares a scoped grant against
const CopyAppSchema = z.object({
  name: z.string(),
  githubApp: z.string().transform((json) => GithubAppConfigSchema.parse(JSON.parse(json))),
});

const CopyMemberSchema = z.object({ impId: z.string(), network: z.string() });
const CheckpointDiskBytesSchema = z.int().positive();

const CopyCheckpointSchema = z
  .object({
    id: z.string(),
    impId: z.string(),
    label: z.string().nullable(),
    createdAt: z.int(),
    meta: z.string().nullable(),
    key: z.string(),
  })
  .transform((checkpoint) => {
    const { meta, ...row } = checkpoint;
    const checkpointMeta = parseCheckpointMeta(meta);

    return {
      ...row,
      ...checkpointMeta,
      diskBytes: CheckpointDiskBytesSchema.parse(checkpointMeta.diskBytes),
    };
  });

const CopyImageSchema = z.object({
  id: z.string(),
  name: z.string(),
  ref: z.string(),
  digest: z.string(),
  source: ImageSourceSchema,
  sourceImp: z.string().nullable(),
  arch: GuestArchSchema,
  sizeBytes: z.int(),
  key: z.string(),
});

type CopyImp = z.infer<typeof CopyImpSchema>;

type CopyCheckpoint = z.infer<typeof CopyCheckpointSchema>;

type CopyImage = z.infer<typeof CopyImageSchema>;

type CopyGrant = z.infer<typeof CopyGrantSchema>;

type CopyApp = z.infer<typeof CopyAppSchema>;

type CopyMember = z.infer<typeof CopyMemberSchema>;

export interface DatabaseCopy {
  readonly imps: readonly CopyImp[];

  readonly checkpoints: readonly CopyCheckpoint[];
  readonly images: readonly CopyImage[];
  readonly grants: readonly CopyGrant[];
  readonly apps: readonly CopyApp[];
  readonly members: readonly CopyMember[];
}

// `VACUUM INTO` copies the database in one read transaction, so a backup run
// sees one consistent view.
export async function readDatabaseCopy(
  db: ImpDatabase,
  path: string,
  now: () => number,
): Promise<DatabaseCopy> {
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true });

  await writeScrubbedCopy(db, path, now);

  const copy = new Database(path, { readonly: true });

  try {
    const imps = copy
      .query(
        `SELECT id, name, COALESCE(image_artifact_id, image_id) AS imageId, image_name AS imageName,
           image_digest AS imageDigest, state, vcpus,
           memory_mib AS memoryMib,
           max_memory_mib AS maxMemoryMib, http_port AS httpPort, egress_policy AS egressPolicy,
           egress_allow AS egressAllow, disk_bytes AS diskBytes,
           backup,
           owner_iss AS ownerIss, owner_sub AS ownerSub, project, labels,
           service_ports AS servicePorts, cpu_limit AS cpuLimit, cpu_weight AS cpuWeight, exposure
           FROM imps WHERE kind = 'user' ORDER BY name`,
      )
      .all();

    const checkpoints = copy
      .query(
        `SELECT artifacts.id AS id, artifacts.origin_imp_id AS impId, artifact_tags.name AS label,
           artifacts.created_at AS createdAt, artifacts.storage_key AS key,
           artifacts.meta AS meta
           FROM artifacts
           LEFT JOIN artifact_tags ON artifact_tags.artifact_id = artifacts.id
             AND artifact_tags.scope LIKE 'imp:%'
           WHERE artifacts.kind = 'checkpoint' AND artifacts.state = 'ready'
             AND artifacts.origin_imp_id IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM artifact_holders
               WHERE artifact_holders.artifact_id = artifacts.id
                 AND artifact_holders.holder = 'imp:' || artifacts.origin_imp_id)
           ORDER BY artifacts.created_at, artifacts.id`,
      )
      .all();

    // An image that a re-add took the last name from stays for the imps that hold it, and is
    // restored under its own ID.
    const imageMetadata =
      copy
        .query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'image_file_metadata'")
        .get() === null
        ? 'SELECT NULL AS files_id, NULL AS ref, NULL AS arch WHERE 0'
        : 'SELECT files_id, ref, arch FROM image_file_metadata';

    const images = copy
      .query(
        `WITH image_metadata AS (${imageMetadata})
         SELECT artifacts.id AS id, artifact_tags.name AS name,
           COALESCE(artifact_tags.ref, image_metadata.ref, json_extract(artifacts.meta, '$.ref'), '') AS ref,
           COALESCE(artifacts.source_digest, artifacts.storage_key) AS digest,
           COALESCE(json_extract(artifacts.meta, '$.source'),
             CASE artifacts.kind WHEN 'template' THEN 'imp' ELSE 'oci' END) AS source,
           artifacts.origin_imp_id AS sourceImp,
           COALESCE(image_metadata.arch, json_extract(artifacts.meta, '$.arch'), ?1) AS arch,
           artifacts.size_bytes AS sizeBytes, artifacts.storage_key AS key
           FROM artifacts
           JOIN artifact_tags ON artifact_tags.artifact_id = artifacts.id
             AND artifact_tags.scope = 'images' AND artifact_tags.alias_of IS NULL
           LEFT JOIN image_metadata ON image_metadata.files_id = artifacts.id
           WHERE artifacts.kind IN ('image', 'template') AND artifacts.state = 'ready'
         UNION ALL
         SELECT artifacts.id AS id, artifacts.id AS name,
           COALESCE(image_metadata.ref, json_extract(artifacts.meta, '$.ref'), '') AS ref,
           COALESCE(artifacts.source_digest, artifacts.storage_key) AS digest,
           COALESCE(json_extract(artifacts.meta, '$.source'),
             CASE artifacts.kind WHEN 'template' THEN 'imp' ELSE 'oci' END) AS source,
           artifacts.origin_imp_id AS sourceImp,
           COALESCE(image_metadata.arch, json_extract(artifacts.meta, '$.arch'), ?1) AS arch,
           artifacts.size_bytes AS sizeBytes, artifacts.storage_key AS key
           FROM artifacts
           LEFT JOIN image_metadata ON image_metadata.files_id = artifacts.id
           WHERE artifacts.kind IN ('image', 'template') AND artifacts.state = 'ready'
             AND NOT EXISTS (
               SELECT 1 FROM artifact_tags
               WHERE artifact_tags.artifact_id = artifacts.id
                 AND artifact_tags.scope = 'images' AND artifact_tags.alias_of IS NULL)
             AND EXISTS (
               SELECT 1 FROM imps
               WHERE imps.image_artifact_id = artifacts.id AND imps.kind = 'user')
         ORDER BY name`,
      )
      .all(readHostGuestArch());

    const grants = copy
      .query(
        'SELECT imp_id AS impId, secret_name AS secretName, filter, scope, repo_pins AS repoPins FROM grants ORDER BY secret_name',
      )
      .all();

    const apps = copy
      .query(
        'SELECT name, github_app AS githubApp FROM secrets WHERE github_app IS NOT NULL ORDER BY name',
      )
      .all();

    const members = copy
      .query(
        `SELECT network_members.imp_id AS impId, networks.name AS network FROM network_members
           JOIN networks ON networks.id = network_members.network_id ORDER BY networks.name`,
      )
      .all();

    return {
      imps: z.array(CopyImpSchema).parse(imps),
      grants: z.array(CopyGrantSchema).parse(grants),
      apps: z.array(CopyAppSchema).parse(apps),
      members: z.array(CopyMemberSchema).parse(members),
      checkpoints:
        checkpointsCopyPart.pick('kept', z.array(CopyCheckpointSchema).parse(checkpoints)).value ??
        [],
      images: z.array(CopyImageSchema).parse(images),
    };
  } finally {
    copy.close();
  }
}

export function toBackupFields(
  imp: CopyImp,
  needsNewIdentity: boolean,
  parts: {
    readonly [Key in 'network-policy' | 'grants']: NonNullable<CopyParts[Key]>;
  },
) {
  const exposure = pickCopyExposure('kept', imp.exposure === 'public');
  const left = exposure.left === null ? [] : [exposure.left];
  const policy = pickCopyPolicy('kept', parts['network-policy']);
  const grants = grantsCopyPart.pick('kept', parts.grants).value;

  invariant(policy !== null && grants !== null);

  const saved = exportImp(
    'kept',
    {
      ...imp,
      maxMemoryMib: imp.maxMemoryMib ?? imp.memoryMib,
      imageName: imp.imageName ?? imp.imageDigest,
      owner:
        imp.ownerIss === null || imp.ownerSub === null
          ? null
          : { iss: imp.ownerIss, sub: imp.ownerSub },
      needsNewIdentity,
      needsDiskGrow: false,
      isBackedUp: imp.backup === 1,
      coldBoots: [],
    },
    { 'network-policy': policy, grants },
    left,
  );

  const definition = saved.definition;
  const network = saved.parts['network-policy'];

  return {
    ...toCopyFields(definition),
    ...saved.parts.grants,
    egressPolicy: network.mode,
    egressAllow: network.allow,
    networks: network.networks,
    maxMemoryMib: imp.maxMemoryMib,
    identityResetPending: definition.needsNewIdentity,
    cpuLimit: definition.cpuLimit,
    cpuWeight: definition.cpuWeight,
    isPublic: exposure.kind === 'drop',
  };
}
