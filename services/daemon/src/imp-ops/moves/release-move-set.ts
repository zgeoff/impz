import type { OperationRunner } from '@impz/durable';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { ArtifactSets } from '../artifact-sets/types';
import { settleMoveOperations } from './settle-move-operations';

// Releases everything a move's set holds: the set itself, once the operations that read it have
// settled, and each artifact the set's holder still holds.
export async function releaseMoveSet(
  deps: Readonly<{
    db: ImpDatabase;
    findRunner: () => OperationRunner<ImpTransaction>;
    sets: Pick<ArtifactSets, 'releaseSet'>;
    artifacts: Pick<ArtifactService, 'releaseArtifact'>;
  }>,
  ticketId: string,
): Promise<void> {
  const holder = `set:move/${ticketId}` as const;

  await settleMoveOperations(deps, holder);

  await deps.sets.releaseSet(`move/${ticketId}`);

  const held = await deps.db
    .selectFrom('artifact_holders')
    .select('artifact_id')
    .where('holder', '=', holder)
    .execute();

  for (const row of held) {
    await deps.artifacts.releaseArtifact(row.artifact_id, { holder });
  }
}
