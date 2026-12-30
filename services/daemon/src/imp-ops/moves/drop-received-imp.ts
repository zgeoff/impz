import type { MoveClaims } from '../../features/moves/move-claims';
import type { MoveFileHolds } from '../../features/moves/move-file-holds';
import { removeStagedImp } from '../../features/moves/remove-staged-imp';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { SetMoveReceiveParts } from './types';

// Drops the ticket's received imp and the artifacts of its fetch once the sender has recorded
// `aborted`. Another ticket's copy with the same ID stays.
export async function dropReceivedImp(
  deps: Readonly<{
    claims: Pick<MoveClaims, 'buildToken'>;
    db: ImpDatabase;
    fileHolds: MoveFileHolds;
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

  await deps.fileHolds.dropFiles(deps.fileHolds.buildHolder('move-receive', row.id));

  getImpdLogger('move')
    .with({ imp: row.name })
    .info('the sender aborted the move; dropped the copy');
}
