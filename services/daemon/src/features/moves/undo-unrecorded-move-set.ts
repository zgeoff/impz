import type { OperationRunner } from '@impz/durable';
import invariant from 'tiny-invariant';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { ARTIFACT_CREATE_KIND } from '../../vm/storage/artifacts/constants';
import type { MoveFileHolds } from './move-file-holds';
import { removeUnusedMoveSetHolds } from './remove-unused-move-set-holds';
import { ARTIFACT_PUBLISH_KIND } from './sets/constants';
import { settleMoveOperations } from './settle-move-operations';

interface UndoDeps {
  readonly db: ImpDatabase;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly fileHolds: Pick<MoveFileHolds, 'buildHolder' | 'dropUnlistedFiles'>;
  readonly sets: { readonly releaseSet: (name: string, trx?: ImpTransaction) => Promise<void> };
}

export async function undoUnrecordedMoveSet(
  deps: Readonly<UndoDeps>,
  ticketId: string | undefined,
  step: 'capture' | 'publish',
): Promise<void> {
  if (ticketId === undefined) {
    return;
  }

  const ticket = await readSendTicket(deps.db, ticketId);

  if (ticket?.done_at === null) {
    return;
  }

  await settleMoveOperations(deps, deps.fileHolds.buildHolder('move', ticketId), [
    ARTIFACT_CREATE_KIND,
    ARTIFACT_PUBLISH_KIND,
  ]);

  const name = `move/${ticketId}`;

  if (step === 'publish') {
    await deps.sets.releaseSet(name);

    return;
  }

  await withImpTransaction(deps.db, async (trx) => {
    await deps.sets.releaseSet(name, trx);

    const cleared = await removeUnusedMoveSetHolds(trx, ticketId, deps.fileHolds);

    invariant(cleared, `Set ${name} still has unresolved holds.`);
  });
}
