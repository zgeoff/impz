import type { ImpDatabase } from '../../platform/db/open-database';
import type { ArtifactService } from '../../vm/storage/artifacts/types';

// Drops the holds that a move's fetch took on each artifact it fetched, so retention may take any
// artifact that no imp holds
export async function releaseFetchedSet(
  deps: Readonly<{
    db: ImpDatabase;
    artifacts: Pick<ArtifactService, 'releaseArtifact'>;
  }>,
  ticketId: string,
): Promise<void> {
  const holder = `set:move-receive/${ticketId}` as const;

  const held = await deps.db
    .selectFrom('artifact_holders')
    .select('artifact_id')
    .where('holder', '=', holder)
    .execute();

  for (const row of held) {
    await deps.artifacts.releaseArtifact(row.artifact_id, { holder });
  }
}
