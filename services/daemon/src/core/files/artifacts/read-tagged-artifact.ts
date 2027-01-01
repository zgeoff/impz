import type { ImpQueries } from '../../../platform/db/open-database';
import { toArtifact } from './to-artifact';
import { toStoredTag } from './to-stored-tag';
import type { Artifact, Tag } from './types';

export async function readTaggedArtifact(db: ImpQueries, tag: Tag): Promise<Artifact | undefined> {
  const stored = toStoredTag(tag);

  const row = await db
    .selectFrom('file_holds')
    .innerJoin('artifacts', 'artifacts.id', 'file_holds.artifact_id')
    .selectAll('artifacts')
    .where('file_holds.holder', '=', stored.scope)
    .where('file_holds.label', '=', stored.name)
    .where('artifacts.state', '=', 'ready')
    .executeTakeFirst();

  return row === undefined ? undefined : toArtifact(row);
}
