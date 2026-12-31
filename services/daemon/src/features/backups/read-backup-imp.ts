import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { ImpCopy } from '../../core/definition/export-imp';
import { toImpDefinition } from '../../core/definition/to-imp-definition';
import type { CopyParts, Left } from '../../core/definition/types';
import { readImageArtifact } from '../../platform/db/create-image';
import type { ImageArtifactRecord } from '../../platform/db/create-image';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { pickCopyExposure } from '../../platform/db/pick-copy-exposure';
import type { SavedCheckpoint } from './types';

const DiskBytesSchema = z.int().positive();

// What the tables say about one imp, before its image and its checkpoints have a place in a backup
export interface BackupImp {
  readonly definition: ImpCopy<'kept'>['definition'];
  readonly parts: Required<Pick<CopyParts, 'grants' | 'network-policy'>>;
  readonly left: readonly Left[];

  // oldest first
  readonly checkpoints: readonly SavedCheckpoint[];

  // undefined when the host holds no copy of the image that the imp was made from
  readonly image: ImageArtifactRecord | undefined;
}

export async function readBackupImp(
  db: ImpQueries,
  imp: ImpRecord,
  copied: Pick<BackupImp, 'checkpoints'> & {
    readonly [Part in keyof BackupImp['parts']]: BackupImp['parts'][Part] | null;
  },
): Promise<BackupImp> {
  const grants = copied.grants;
  const policy = copied['network-policy'];

  invariant(grants && policy, 'a backup keeps the grants and the policy of each imp');

  for (const checkpoint of copied.checkpoints) {
    DiskBytesSchema.parse(checkpoint.diskBytes);
  }

  const exposure = pickCopyExposure('kept', imp.publicAuth !== null);

  return {
    definition: {
      ...toImpDefinition(imp, []),
      servicePorts: await readSettledPorts(db, imp),
    },
    parts: { grants, 'network-policy': policy },
    left: exposure.left === null ? [] : [exposure.left],
    checkpoints: copied.checkpoints,
    image:
      imp.imageArtifactId === null ? undefined : await readImageArtifact(db, imp.imageArtifactId),
  };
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
