import invariant from 'tiny-invariant';
import { updateImpCommitted } from '../../core/state/update-imp-committed';
import { isStagedFor } from '../../platform/db/is-staged-for';
import type { ImpDatabase } from '../../platform/db/open-database';
import { updateMoveTicket } from '../../platform/db/read-move-ticket';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { SetMoveReceiveParts } from './types';

// Makes the ticket's received imp runnable once the sender has recorded `moved`. A commit that
// landed already is left as it is, and another ticket's staged copy with the same ID is refused.
export async function commitReceivedImp(
  deps: Readonly<{
    db: ImpDatabase;
    parts: Pick<SetMoveReceiveParts, 'imps' | 'onCommitted' | 'now' | 'sleepMemory'>;
  }>,
  row: Readonly<MoveTicketRow>,
): Promise<void> {
  if (row.imp_id === null) {
    throw new Error(`the ticket ${row.id} names no imp to commit`);
  }

  await deps.parts.imps.withImpId(
    row.imp_id,
    async (imp) => {
      if (imp === undefined) {
        throw new Error(`the received imp of ${row.id} is gone`);
      }

      invariant(
        imp.moveState !== 'receiving' || isStagedFor(imp, row.id),
        `the received imp ${imp.id} is the staged copy of another ticket`,
      );

      const isWarm = row.warm !== null;

      if (
        isWarm &&
        imp.moveState === 'receiving' &&
        (await deps.parts.sleepMemory.read(imp.id)) === null
      ) {
        throw new Error(`the received memory of ${row.id} is not complete`);
      }

      if (imp.moveState === 'receiving') {
        await updateImpCommitted(deps.db, imp.id, deps.parts.now(), { isWarm });

        deps.parts.onCommitted(row.name);

        getImpdLogger('move').with({ imp: row.name }).info('committed; it lives here now');
      }
    },
    { isMove: true },
  );

  await updateMoveTicket(deps.db, row.id, { committed_at: deps.parts.now() });
}
