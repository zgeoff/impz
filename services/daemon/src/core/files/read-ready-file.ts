import type { ArtifactRow } from '../../platform/db/artifact-row';
import type { ImpQueries } from '../../platform/db/open-database';

export function readReadyFile(db: ImpQueries, id: string): Promise<ArtifactRow | undefined> {
  return db
    .selectFrom('artifacts')
    .selectAll()
    .where('id', '=', id)
    .where('state', '=', 'ready')
    .executeTakeFirst();
}
