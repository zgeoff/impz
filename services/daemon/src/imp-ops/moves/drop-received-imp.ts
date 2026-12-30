import type { MoveClaims } from '../../features/moves/move-claims';
import { removeStagedImp } from '../../features/moves/remove-staged-imp';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { releaseFetchedSet } from './release-fetched-set';
import type { SetMoveReceiveParts } from './types';

// Drops the ticket's received imp and the artifacts of its fetch once the sender has recorded
// `aborted`. Another ticket's copy with the same ID stays.
export async function dropReceivedImp(
  deps: Readonly<{
    claims: Pick<MoveClaims, 'buildToken'>;
    db: ImpDatabase;
    artifacts: Pick<ArtifactService, 'releaseArtifact'>;
    parts: Pick<SetMoveReceiveParts, 'imps'>;
  }>,
  row: Readonly<MoveTicketRow>,
): Promise<void> {
  if (row.imp_id !== null) {
    await removeStagedImp(
      { ...deps.parts, claims: deps.claims },
      {
        id: row.imp_id,
        name: row.name,
      },
      row.id,
    );
  }

  await releaseFetchedSet(deps, row.id);

  getImpdLogger('move')
    .with({ imp: row.name })
    .info('the sender aborted the move; dropped the copy');
}
