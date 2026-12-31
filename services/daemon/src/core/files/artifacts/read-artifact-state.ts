import type { ImpQueries } from '../../../platform/db/open-database';
import type { ArtifactKind } from './types';

interface ArtifactState {
  readonly kind: ArtifactKind;
  readonly state: 'ready' | 'removing';
}

export function readArtifactState(
  db: ImpQueries,
  artifactId: string,
): Promise<ArtifactState | undefined> {
  return db
    .selectFrom('artifacts')
    .select(['kind', 'state'])
    .where('id', '=', artifactId)
    .executeTakeFirst();
}
