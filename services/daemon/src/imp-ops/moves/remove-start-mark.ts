import type { MoveClaims } from '../../features/moves/move-claims';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { toMoveClaim } from '../../platform/db/to-move-claim';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { MarkUndoSchema } from './mark-undo-schema';
import { removeUnticketedHistory } from './remove-unticketed-history';

interface StartMarkDeps {
  readonly claims: Pick<MoveClaims, 'writeClaim'>;
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'removeArtifact'>;
  readonly artifacts: Pick<ArtifactService, 'releaseArtifact'>;
}

// The undo of a start's mark: it removes the history the mark wrote, which is this start's own
// whoever holds the imp, then the start's claim, unless a ticket owns the imp or the mark never
// took it.
export async function removeStartMark(
  deps: Readonly<StartMarkDeps>,
  request: Readonly<{ operationId: string; impId: string; undoRecord: unknown }>,
): Promise<void> {
  await removeUnticketedHistory(deps, request.operationId);

  const record = MarkUndoSchema.parse(request.undoRecord ?? {});

  if (record.isBeforeMark === true) {
    return;
  }

  await withImpTransaction(deps.db, async (trx) => {
    const imp = await readImpById(trx, request.impId);

    const key = `starting/${request.operationId}`;

    if (imp !== undefined && toMoveClaim(imp.claim)?.key === key) {
      await deps.claims.writeClaim(trx, imp, key, null);
    }
  });
}
