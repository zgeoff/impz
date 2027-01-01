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
    .selectFrom('file_holds')
    .innerJoin('artifacts', 'artifacts.id', 'file_holds.artifact_id')
    .selectAll('artifacts')
    .select((eb) => eb.ref('file_holds.label').$notNull().as('key'))
    .where('file_holds.holder', '=', 'boot')
    .where('file_holds.label', 'is not', null)
    .where('artifacts.state', '=', 'ready')
    .orderBy('file_holds.label', 'asc')
    .execute();

  return rows.map((row) => ({ key: row.key, artifact: toArtifact(row) }));
}
