import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { buildImpDiskHolder } from '../files/artifacts/build-imp-disk-holder';

// The storage key of the files that a new imp's disk is copied from, which the imp holds until its
// disk no longer needs them
export async function readDiskSourceKey(
  db: ImpQueries,
  imp: Readonly<Pick<ImpRecord, 'id'>>,
): Promise<string> {
  const held = await db
    .selectFrom('file_holds')
    .innerJoin('artifacts', 'artifacts.id', 'file_holds.artifact_id')
    .select('artifacts.storage_key')
    .where('file_holds.holder', '=', buildImpDiskHolder(imp.id))
    .executeTakeFirst();

  invariant(held !== undefined, `imp ${imp.id} holds no files to copy its disk from`);

  return held.storage_key;
}
