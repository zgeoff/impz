import { checkpointCopies } from '../../features/checkpoints/checkpoint-copies';
import type { MoveFileHolder, MoveFileHolds } from '../../features/moves/move-file-holds';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { removeReplayDisk } from './remove-replay-disk';

interface ReplayLeftoversDeps {
  readonly db: ImpDatabase;
  readonly fileHolds: Pick<MoveFileHolds, 'dropUnlistedFiles'>;
  readonly storage: Pick<StorageBackend, 'removeImpDisk' | 'resolveImpPaths'>;
}

interface ReplayLeftoversRequest {
  readonly ticketId: string;
  readonly impId: string;
  readonly holder: MoveFileHolder;

  // what the ticket fetched, which the replay still reads
  readonly fetchedIDs: readonly string[];
}

// Removes what an earlier run of a ticket's replay made: its working disk, and each checkpoint of
// the received imp. The imp is new on this host, so an earlier run made every checkpoint it holds,
// and everything the ticket holds that it didn't fetch. Retention removes the files.
export async function removeReplayLeftovers(
  deps: Readonly<ReplayLeftoversDeps>,
  request: Readonly<ReplayLeftoversRequest>,
): Promise<void> {
  await removeReplayDisk(deps.storage, request.ticketId);

  await withImpTransaction(deps.db, async (trx, atMs) => {
    await checkpointCopies.dropCopied(trx, request.impId, atMs);
    await deps.fileHolds.dropUnlistedFiles(request.holder, request.fetchedIDs, trx);
  });
}
