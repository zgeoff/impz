import type { ImpQueries } from '../../../platform/db/open-database';
import { toArtifact } from './to-artifact';
import type { Artifact } from './types';

export async function readArtifact(db: ImpQueries, id: string): Promise<Artifact | undefined> {
  const row = await db.selectFrom('artifacts').selectAll().where('id', '=', id).executeTakeFirst();

  return row === undefined ? undefined : toArtifact(row);
}
