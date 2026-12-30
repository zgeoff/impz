import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  GithubAppConfigSchema,
  GrantFilterSchema,
  GrantScopeSchema,
  GuestArchSchema,
  ImageSourceSchema,
  LabelsSchema,
} from '@impz/api';
import type { ImpState } from '@impz/api';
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
import { parseStoredPolicy, pickCopyPolicy } from '../../platform/db/read-egress-policy';
import { parseServicePorts } from '../../platform/db/service-ports-schema';
import { writeScrubbedCopy } from '../../platform/db/write-database-copy';
import { collectGrantLists } from '../../platform/secrets/collect-grant-lists';
import { BACKUP_TREE } from '../../vm/storage/build-imp-paths';
import type { BackupTree } from '../../vm/storage/storage-backend';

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
    const servicePorts =
      copy
        .query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'unsettled_addresses'")
        .get() === null
        ? 'service_ports'
        : `(SELECT json_group_object(port.key, port.value) FROM json_each(imps.service_ports) AS port
            WHERE NOT EXISTS (SELECT 1 FROM unsettled_addresses AS pending
              WHERE pending.imp_id = imps.id AND pending.service = port.key))`;

    const imps = copy
      .query(
        `SELECT id, name, COALESCE(image_artifact_id, image_id) AS imageId, image_name AS imageName,
           image_digest AS imageDigest, state, vcpus,
           memory_mib AS memoryMib,
           max_memory_mib AS maxMemoryMib, http_port AS httpPort, egress_policy AS egressPolicy,
           egress_allow AS egressAllow, disk_bytes AS diskBytes,
           backup,
           owner_iss AS ownerIss, owner_sub AS ownerSub, project, labels,
           ${servicePorts} AS servicePorts, cpu_limit AS cpuLimit, cpu_weight AS cpuWeight, exposure
           FROM imps WHERE NOT (claim_feature IS 'images' AND claim_key IS ('builder/' || id))
           ORDER BY name`,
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
           COALESCE(json_extract(artifacts.meta, '$.sourceImp'), artifacts.origin_imp_id) AS sourceImp,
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
           COALESCE(json_extract(artifacts.meta, '$.sourceImp'), artifacts.origin_imp_id) AS sourceImp,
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
               WHERE imps.image_artifact_id = artifacts.id
                 AND NOT (imps.claim_feature IS 'images' AND imps.claim_key IS ('builder/' || imps.id)))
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

export interface BackupDiskCopy {
  readonly state: ImpState;
  readonly needsNewIdentity: boolean;
  readonly synced: boolean;
}

interface ReadManifestOptions {
  readonly runId: string;
  readonly createdAt: Date;
  readonly treePath: string;
  readonly copy: DatabaseCopy;
  readonly copies: ReadonlyMap<string, BackupDiskCopy>;
  readonly tree: BackupTree;
  readonly excluded: readonly {
    readonly id: string;
    readonly project: string | null;
    readonly name: string;
    readonly reason: string;
  }[];
  readonly database: { readonly file: string; readonly sizeBytes: number } | null;
}

export function readBackupManifest(options: Readonly<ReadManifestOptions>) {
  const readTreeUsedBytes = (file: string): number =>
    statSync(join(options.treePath, file)).blocks * 512;

  const copy = options.copy;
  const copies = options.copies;
  const tree = options.tree;

  const digests = new Map(copy.images.map((image) => [image.id, image.digest]));
  const githubAppSecrets = new Set(copy.apps.map((app) => app.name));

  const grantLists = new Map(
    copy.imps.map((imp) => [
      imp.id,
      collectGrantLists(
        copy.grants.flatMap((grant) =>
          grant.impId === imp.id
            ? [{ secret: grant.secretName, filter: grant.filter, scope: grant.scope }]
            : [],
        ),
        githubAppSecrets,
      ),
    ]),
  );

  return {
    version: 1 as const,
    runId: options.runId,
    createdAt: options.createdAt,
    imps: copy.imps
      .filter((imp) => tree.impIds.has(imp.id))
      .map((imp) => {
        const grants = {
          grants: grantLists.get(imp.id)?.grants ?? [],
          filteredGrants: grantLists.get(imp.id)?.filteredGrants ?? [],
          scopedGrants: copy.grants.flatMap((grant) => {
            const githubApp = copy.apps.find((app) => app.name === grant.secretName)?.githubApp;

            return grant.impId === imp.id && grant.scope !== null && githubApp !== undefined
              ? [
                  {
                    secret: grant.secretName,
                    filter: grant.filter,
                    scope: grant.scope,
                    clientId: githubApp.clientId,
                    permissions: githubApp.permissions ?? null,
                    repoPins: grant.repoPins,
                  },
                ]
              : [];
          }),
        };

        const policy = parseStoredPolicy(imp.egressPolicy, imp.egressAllow);

        const networks = copy.members
          .filter((member) => member.impId === imp.id)
          .map((member) => member.network);

        const checkpoints = copy.checkpoints
          .filter(
            (checkpoint) => checkpoint.impId === imp.id && tree.checkpointIds.has(checkpoint.id),
          )
          .map((checkpoint) => ({
            id: checkpoint.id,
            label: checkpoint.label,
            createdAt: new Date(checkpoint.createdAt),
            disk: BACKUP_TREE.buildCheckpointDisk(imp.id, checkpoint.id),
            identity: checkpoint.identity,
            diskBytes: checkpoint.diskBytes,
            usedBytes: readTreeUsedBytes(BACKUP_TREE.buildCheckpointDisk(imp.id, checkpoint.id)),
          }));

        const disk = copies.get(imp.id);

        invariant(disk);

        const fields = toBackupFields(imp, disk.needsNewIdentity, {
          'network-policy': { ...policy, networks },
          grants,
        });

        return Object.assign(fields, {
          id: imp.id,
          imageDigest: imp.imageId === null ? '' : (digests.get(imp.imageId) ?? ''),
          absentImageName: imp.imageId === null ? (imp.imageName ?? '') : undefined,
          state: disk.state,
          synced: disk.synced,
          dir: BACKUP_TREE.buildImpDir(imp.id),
          grantsScoped: true,
          disk: BACKUP_TREE.buildDisk(imp.id),
          usedBytes: readTreeUsedBytes(BACKUP_TREE.buildDisk(imp.id)),
          checkpoints,
        });
      }),
    excluded: options.excluded,
    images: copy.images
      .filter((image) => tree.imageDigests.has(image.digest))
      .map((image) => ({
        name: image.name,
        ref: image.ref,
        digest: image.digest,
        source: image.source,
        sourceImp: image.sourceImp,
        arch: image.arch,
        sizeBytes: image.sizeBytes,
        dir: BACKUP_TREE.buildImageDir(image.digest),
      })),
    database: options.database,
  };
}

function toBackupFields(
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
