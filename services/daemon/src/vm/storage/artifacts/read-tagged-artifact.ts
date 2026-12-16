import type { ImpQueries } from '../../../platform/db/open-database';
import { toArtifact } from './to-artifact';
import { toStoredTag } from './to-stored-tag';
import type { Artifact, Tag } from './types';

export async function readTaggedArtifact(db: ImpQueries, tag: Tag): Promise<Artifact | undefined> {
  const stored = toStoredTag(tag);

  const row = await db
    .selectFrom('artifact_tags')
    .innerJoin('artifacts', 'artifacts.id', 'artifact_tags.artifact_id')
    .selectAll('artifacts')
    .where('artifact_tags.scope', '=', stored.scope)
    .where('artifact_tags.name', '=', stored.name)
    .where('artifacts.state', '=', 'ready')
    .executeTakeFirst();

  return row === undefined ? undefined : toArtifact(row);
}
