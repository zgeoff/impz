import { readImpById, writeImpMove } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readOpenSendTicket } from '../../platform/db/read-send-ticket';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { MarkUndoSchema } from './mark-undo-schema';
import { removeUnticketedHistory } from './remove-unticketed-history';

interface StartMarkDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'removeArtifact'>;
  readonly artifacts: Pick<ArtifactService, 'releaseArtifact'>;
}

// The undo of a start's mark: it removes the history the mark wrote, which is this start's own
// whoever holds the imp's mark, then the mark itself, unless a ticket owns the imp or the mark
// never took it.
export async function removeStartMark(
  deps: Readonly<StartMarkDeps>,
  request: Readonly<{ operationId: string; impId: string; undoRecord: unknown }>,
): Promise<void> {
  await removeUnticketedHistory(deps, request.operationId);

  const record = MarkUndoSchema.parse(request.undoRecord ?? {});

  const ticket = await readOpenSendTicket(deps.db, request.impId);

  if (ticket !== undefined || record.isBeforeMark === true) {
    return;
  }

  const imp = await readImpById(deps.db, request.impId);

  if (imp?.moveState === 'sending') {
    await withImpTransaction(deps.db, (trx, at) => writeImpMove(trx, at, imp.id, null));
  }
}
