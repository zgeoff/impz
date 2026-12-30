import { formatImpRef } from '@impz/api';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { ImpCopy } from '../../core/definition/export-imp';
import { toImpDefinition } from '../../core/definition/to-imp-definition';
import type { CopyParts, Left } from '../../core/definition/types';
import { checkpointsCopyPart, listCheckpoints } from '../../platform/db/checkpoint-record';
import type { CheckpointRecord } from '../../platform/db/checkpoint-record';
import { grantsCopyPart, listGrants } from '../../platform/db/create-checked-grant';
import { readImageArtifact } from '../../platform/db/create-image';
import type { ImageArtifactRecord } from '../../platform/db/create-image';
import type { ImpRecord } from '../../platform/db/list-imps';
import { listScopedGrants } from '../../platform/db/list-scoped-grants';
import type { ImpQueries } from '../../platform/db/open-database';
import { pickCopyExposure } from '../../platform/db/pick-copy-exposure';
import { pickCopyPolicy, readEgressPolicy } from '../../platform/db/read-egress-policy';
import { collectGrantLists } from '../../platform/secrets/collect-grant-lists';

const DiskBytesSchema = z.int().positive();

// What the tables say about one imp, before its image and its checkpoints have a place in a backup
export interface BackupImp {
  readonly definition: ImpCopy<'kept'>['definition'];
  readonly parts: Required<Pick<CopyParts, 'grants' | 'network-policy'>>;
  readonly left: readonly Left[];

  // oldest first
  readonly checkpoints: readonly CheckpointRecord[];

  // the ID of its image's files; null when the host holds no copy of the image
  readonly imageID: string | null;
  readonly image: ImageArtifactRecord | undefined;
}

export async function readBackupImp(db: ImpQueries, imp: ImpRecord): Promise<BackupImp> {
  const listed = await listCheckpoints(db, imp.id);

  const checkpoints = checkpointsCopyPart.pick('kept', listed.toReversed()).value ?? [];

  for (const checkpoint of checkpoints) {
    DiskBytesSchema.parse(checkpoint.diskBytes);
  }

  const policy = await readEgressPolicy(db, imp.id);

  invariant(policy, `imp ${formatImpRef(imp)} lost its egress policy under its turn`);

  const networks = await listImpNetworks(db, imp.id);

  const network = pickCopyPolicy('kept', { ...policy, networks });

  invariant(network);

  const exposure = pickCopyExposure('kept', imp.publicAuth !== null);
  const imageID = imp.imageArtifactId;

  return {
    definition: {
      ...toImpDefinition(imp, []),
      servicePorts: await readSettledPorts(db, imp),
    },
    parts: { grants: await readGrants(db, imp.id), 'network-policy': network },
    left: exposure.left === null ? [] : [exposure.left],
    checkpoints,
    imageID,
    image: imageID === null ? undefined : await readImageArtifact(db, imageID),
  };
}

async function listImpNetworks(db: ImpQueries, id: string): Promise<string[]> {
  const rows = await db
    .selectFrom('network_members')
    .innerJoin('networks', 'networks.id', 'network_members.network_id')
    .select('networks.name')
    .where('network_members.imp_id', '=', id)
    .orderBy('networks.name')
    .execute();

  return rows.map((row) => row.name);
}

// Leaves out a service whose address is still changing, because another host can't finish it.
async function readSettledPorts(db: ImpQueries, imp: ImpRecord): Promise<Record<string, number>> {
  const rows = await db
    .selectFrom('unsettled_addresses')
    .select('service')
    .where('imp_id', '=', imp.id)
    .execute();

  const unsettled = new Set(rows.map((row) => row.service));

  return Object.fromEntries(
    Object.entries(imp.servicePorts).filter(([service]) => !unsettled.has(service)),
  );
}

async function readGrants(db: ImpQueries, id: string): Promise<BackupImp['parts']['grants']> {
  const grants = await listGrants(db, id);

  const apps = await db
    .selectFrom('secrets')
    .select('name')
    .where('github_app', 'is not', null)
    .execute();

  const appNames = new Set(apps.map((secret) => secret.name));

  const scoped = await listScopedGrants(db, id);

  const part = grantsCopyPart.pick('kept', {
    ...collectGrantLists(grants, appNames),
    scopedGrants: scoped.map((row) => ({
      secret: row.secretName,
      filter: row.filter,
      scope: row.scope,
      clientId: row.githubApp.clientId,
      permissions: row.githubApp.permissions ?? null,
      repoPins: row.repoPins,
    })),
  }).value;

  invariant(part);

  return part;
}
