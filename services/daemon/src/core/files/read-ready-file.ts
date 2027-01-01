import type { ImpQueries } from '../../platform/db/open-database';
import type { ArtifactRow } from './artifacts/artifact-row';

export function readReadyFile(db: ImpQueries, id: string): Promise<ArtifactRow | undefined> {
  return db
    .selectFrom('artifacts')
    .selectAll()
    .where('id', '=', id)
    .where('state', '=', 'ready')
    .executeTakeFirst();
}
