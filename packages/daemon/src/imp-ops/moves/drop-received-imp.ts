import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { releaseFetchedSet } from './release-fetched-set';
import type { SetMoveReceiveParts } from './types';

// Drops the received imp and the artifacts of its fetch once the sender has recorded `aborted`
export async function dropReceivedImp(
  deps: Readonly<{
    db: ImpDatabase;
    artifacts: Pick<ArtifactService, 'releaseArtifact'>;
    parts: Pick<SetMoveReceiveParts, 'imps'>;
  }>,
  row: Readonly<MoveTicketRow>,
): Promise<void> {
  if (row.imp_id !== null) {
    const imp = await readImpById(deps.db, row.imp_id);

    if (imp !== undefined) {
      await deps.parts.imps.destroyStagedImp(imp.id);
    }
  }

  await releaseFetchedSet(deps, row.id);

  getImpdLogger('move')
    .with({ imp: row.name })
    .info('the sender aborted the move; dropped the copy');
}
