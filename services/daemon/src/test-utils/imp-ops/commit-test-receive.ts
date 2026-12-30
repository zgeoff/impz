import { updateImpCommitted } from '../../core/state/update-imp-committed';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import {
  readMoveTicket,
  updateMoveTicket,
  writeMoveTicket,
} from '../../platform/db/read-move-ticket';
import { seedImpMoveTicket } from '../platform/seed-imp-move-ticket';
import { updateImpMove } from '../platform/seed-move-claim';
import { buildMockMoveTicketRow } from './build-mock-move-ticket-row';
import { createTestMoveClaims } from './create-test-move-claims';

export async function commitTestReceive(
  db: ImpDatabase,
  id: string,
  atMs: number,
  options: { isWarm?: boolean } = {},
) {
  const ticket = 'ticket';

  const imp = await readImpById(db, id);

  if (imp?.moveState === null) {
    await updateImpMove(db, id, 'receiving');
  }

  if ((await readMoveTicket(db, ticket)) === undefined) {
    await writeMoveTicket(db, buildMockMoveTicketRow({ id: ticket, kind: 'set', imp_id: id }));
  }

  await seedImpMoveTicket({ db }, id, ticket);

  const claims = createTestMoveClaims(db);

  return updateImpCommitted(db, id, atMs, {
    ...options,
    prepare: () => Promise.resolve(true),
    complete: async (trx, received) => {
      await claims.writeClaim(trx, received, `arriving/${ticket}`, null);

      await updateMoveTicket(trx, ticket, { committed_at: atMs });
    },
  });
}
