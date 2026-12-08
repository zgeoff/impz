import { formatImpRef } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import { ImpdError } from '../../platform/errors/impd-error';
import type { SendTickets } from './create-send-tickets';

// A ticketed imp's move is the ticket's to change, so the stream path leaves it alone.
export async function requireNoSendTicket(
  tickets: Pick<SendTickets, 'readImpTicket'>,
  imp: ImpRecord,
): Promise<void> {
  const ticket = await tickets.readImpTicket(imp.id);

  if (ticket !== undefined) {
    const name = formatImpRef(imp);

    throw new ImpdError('CONFLICT', {
      message: `${name} has a send ticket: only the receiver's calls, or an abort, change its move`,
      data: { kind: 'imp' as const, name },
    });
  }
}
