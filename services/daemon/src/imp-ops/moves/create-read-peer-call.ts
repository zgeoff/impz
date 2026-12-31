import type { PeerCall } from '../../features/moves/sets/create-peer-repository';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readMoveTicket, readSetTicketText } from '../../platform/db/read-move-ticket';
import { resolveSenderTarget } from './call-sender';
import type { SetMoveReceiveParts } from './types';

// What a read of a set that a peer sent presents: the sender's address as its trust records it now,
// the issuer that must sign the answer, and the ticket's secret from this host's own record.
export function createReadPeerCall(
  db: ImpDatabase,
  readParts: () => Pick<SetMoveReceiveParts, 'peer' | 'ranges'>,
): (ticketId: string) => Promise<PeerCall> {
  return async (ticketId) => {
    const row = await readMoveTicket(db, ticketId);
    const text = await readSetTicketText(db, ticketId);

    if (row === undefined || text === undefined) {
      throw new Error(`the set ticket ${ticketId} is gone, so its set cannot be read`);
    }

    const target = await resolveSenderTarget(readParts(), row);

    if (target === null) {
      throw new Error(`the sender of set ticket ${ticketId} is not trusted here any more`);
    }

    return { ...target, ticket: text };
  };
}
