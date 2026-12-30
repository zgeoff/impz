import { formatImpRef } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { SendTicketRecord } from '../../platform/db/read-send-ticket';
import type { LiveGuard } from '../../platform/db/types';
import { ImpdError } from '../../platform/errors/impd-error';
import type { SendTickets } from './create-send-tickets';

// Writes `aborted` for the imp's ticket through the same write as the receiver's abort. An imp
// whose ticket has `moved` refuses: the receiver may run its copy, so this copy must stay as it is.
// On an expired ticket it writes the `aborted` that the expiry would write.
export async function abortTicketedImp(
  tickets: Pick<SendTickets, 'abortTicket'>,
  imp: ImpRecord,
  ticket: SendTicketRecord,
  guard?: LiveGuard,
): Promise<void> {
  const answer = await tickets.abortTicket(ticket, 'any-time', guard);

  if (answer.outcome === 'moved') {
    const name = formatImpRef(imp);

    throw new ImpdError('CONFLICT', {
      message: `${name} has moved already: the receiver's done removes this copy`,
      data: { kind: 'imp' as const, name },
    });
  }
}
