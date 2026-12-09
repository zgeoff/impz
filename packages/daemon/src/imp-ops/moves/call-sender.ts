import type { ImpDatabase } from '../../platform/db/open-database';
import { readMoveTicket, readSetTicketText } from '../../platform/db/read-move-ticket';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { callSendPeer } from './call-send-peer';
import type { SendPeerCall, SendPeerResult } from './call-send-peer';
import { requireHostUrl } from './require-host-url';
import type { SetMoveReceiveParts } from './types';

type DialParts = Pick<SetMoveReceiveParts, 'peer' | 'ranges'>;

// The issuer of the ticket's sender and the URL that its trust recorded, checked as a trust checks
// it, at each dial. Null when the sender is not trusted here any more.
export async function resolveSenderTarget(
  parts: DialParts,
  row: Pick<MoveTicketRow, 'peer_issuer'>,
): Promise<{ readonly url: string; readonly issuer: string } | null> {
  if (row.peer_issuer === null) {
    return null;
  }

  const host = await parts.peer.signer.readIssuer(row.peer_issuer);

  if (host === null || host.url === null) {
    return null;
  }

  try {
    return {
      issuer: row.peer_issuer,
      url: requireHostUrl(parts.ranges, host.url),
    };
  } catch {
    return null;
  }
}

// Calls one of the sender's routes for the ticket, with the secret that this host's own record
// holds. Null when the call cannot be made: the sender is not trusted, or the ticket is gone.
// `beforeCall` runs once the sender is known to be dialable, just before the request goes out.
export async function callSender(
  db: ImpDatabase,
  parts: DialParts,
  request: Readonly<{
    ticketId: string;
    call: SendPeerCall;
    beforeCall?: () => Promise<void>;
  }>,
): Promise<SendPeerResult | null> {
  const row = await readMoveTicket(db, request.ticketId);
  const text = await readSetTicketText(db, request.ticketId);

  if (row === undefined || text === undefined) {
    return null;
  }

  const target = await resolveSenderTarget(parts, row);

  if (target === null) {
    return null;
  }

  await request.beforeCall?.();

  return callSendPeer(parts.peer, target, request.call, text);
}
