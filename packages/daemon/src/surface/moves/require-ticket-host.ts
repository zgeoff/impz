import { MoveRequestError } from '../../imp-ops/moves/move-request-error';
import type { CheckedTicket } from '../../imp-ops/moves/require-move-ticket';
import type { PeerCaller } from '../../imp-ops/moves/types';

// A ticket made before tickets named their host names none, so no host matches it.
export function requireTicketHost(checked: CheckedTicket, caller: Readonly<PeerCaller>): void {
  if (checked.row.peer_issuer !== caller.issuer) {
    throw new MoveRequestError('FORBIDDEN', 'this move ticket was not made for this host');
  }
}
