import type { ImpQueries } from '../../../platform/db/open-database';
import { toArtifact } from './to-artifact';
import type { Artifact } from './types';

export interface TaggedBootTemplate {
  // the template's key, which is its tag's name
  readonly key: string;
  readonly artifact: Artifact;
}

// the ready artifact under each `boot` tag
export async function readBootTemplates(db: ImpQueries): Promise<TaggedBootTemplate[]> {
  const rows = await db
    .selectFrom('artifact_tags')
    .innerJoin('artifacts', 'artifacts.id', 'artifact_tags.artifact_id')
    .selectAll('artifacts')
    .select('artifact_tags.name as tag_name')
    .where('artifact_tags.scope', '=', 'boot')
    .where('artifacts.state', '=', 'ready')
    .orderBy('artifact_tags.name', 'asc')
    .execute();

  return rows.map((row) => ({ key: row.tag_name, artifact: toArtifact(row) }));
}
