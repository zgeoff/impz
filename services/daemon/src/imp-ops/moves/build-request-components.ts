import type { CoveredComponent } from '../../features/moves/trust/types';
import { MOVE_TICKET_HEADER } from './build-ticket-header';

// The components that a peer request's signature must cover: the method and the target URI always,
// and each of the other headers the request carries, the ticket's included. A call that opens a
// move carries no ticket, and a call that needs one without it is refused where the ticket is read.
export function buildRequestComponents(headerNames: ReadonlySet<string>): CoveredComponent[] {
  const names = [
    '@method',
    '@target-uri',
    ...['content-digest', MOVE_TICKET_HEADER].filter((name) => headerNames.has(name)),
  ];

  return names.map((name) => ({ name, isReq: false }));
}
