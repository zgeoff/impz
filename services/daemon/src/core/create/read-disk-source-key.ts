import invariant from 'tiny-invariant';
import { buildImpDiskHolder } from '../../platform/db/build-imp-disk-holder';
import { readImageArtifact } from '../../platform/db/create-image';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';

// The storage key of the files that a new imp's disk is copied from: the files that the imp holds
// for its disk, or its image when it holds none.
export async function readDiskSourceKey(
  db: ImpQueries,
  imp: Readonly<Pick<ImpRecord, 'id' | 'imageArtifactId'>>,
): Promise<string> {
  const held = await db
    .selectFrom('file_holds')
    .innerJoin('artifacts', 'artifacts.id', 'file_holds.artifact_id')
    .select('artifacts.storage_key')
    .where('file_holds.holder', '=', buildImpDiskHolder(imp.id))
    .executeTakeFirst();

  if (held !== undefined) {
    return held.storage_key;
  }

  invariant(imp.imageArtifactId !== null, 'a create names the files its disk is copied from');

  const image = await readImageArtifact(db, imp.imageArtifactId);

  invariant(image !== undefined, `imp ${imp.id} holds an image that is gone`);

  return image.storageKey;
}
