import type { MoveClaims } from '../../features/moves/move-claims';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readOpenSendTicket } from '../../platform/db/read-send-ticket';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { abortTicketedImp } from './abort-ticketed-imp';
import type { SendTickets } from './create-send-tickets';

interface MarkDeps {
  readonly claims: Pick<MoveClaims, 'writeClaim'>;
  readonly db: ImpDatabase;
}

// Ends the claim of a start in the same transaction that finds no open send ticket for its imp, so
// a ticket that a start recorded meanwhile is never left open beside an unclaimed imp. Returns
// false, and writes nothing, when a ticket exists: the ticket owns the move then.
export function removeUnticketedMark(
  deps: Readonly<MarkDeps>,
  impId: string,
  key: string,
): Promise<boolean> {
  return withImpTransaction(deps.db, async (trx) => {
    if ((await readOpenSendTicket(trx, impId)) !== undefined) {
      return false;
    }

    const imp = await readImpById(trx, impId);

    if (imp?.claim !== undefined) {
      await deps.claims.writeClaim(trx, imp, key, null);
    }

    return true;
  });
}

// Ends the start's claim on the imp, or, when the start recorded its ticket after the caller's
// read, aborts that ticket, so a ticket never stays open beside an unclaimed imp.
export async function removeMarkOrAbortTicket(
  deps: Readonly<MarkDeps & { tickets: Pick<SendTickets, 'readImpTicket' | 'abortTicket'> }>,
  imp: ImpRecord,
  key: string,
): Promise<void> {
  const isCleared = await removeUnticketedMark(deps, imp.id, key);

  if (isCleared) {
    return;
  }

  const landed = await deps.tickets.readImpTicket(imp.id);

  if (landed !== undefined) {
    await abortTicketedImp(deps.tickets, imp, landed);
  }
}
