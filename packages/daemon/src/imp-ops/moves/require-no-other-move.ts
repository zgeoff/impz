import { formatImpRef } from '@impz/api';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readOpenSendTicket } from '../../platform/db/read-send-ticket';
import { ImpdError } from '../../platform/errors/impd-error';
import { requireNoOtherStart } from './require-no-other-start';

// Refuses a start of an imp that has a send ticket, or that another start has under way: an
// operator's abort clears the mark of a start that has not recorded its ticket, and that start's
// record would then land on this start's mark.
export async function requireNoOtherMove(
  db: ImpDatabase,
  imp: Readonly<{ id: string; name: string; project: string | null }>,
  operationId: string,
): Promise<void> {
  const ticket = await readOpenSendTicket(db, imp.id);

  if (ticket !== undefined) {
    throw new ImpdError('CONFLICT', { message: `${formatImpRef(imp)} has a move already` });
  }

  await requireNoOtherStart(db, imp, operationId);
}
