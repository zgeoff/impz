import type { CoveredComponent } from '../../identity/trust/types';
import { MOVE_TICKET_HEADER } from './build-ticket-header';
import { MOVE_FINISH_HEADER, MOVE_PART_HEADER } from './move-header';

// The components that a peer request's signature must cover: the method, the target URI and the
// ticket always, and each of the other headers the request carries. The sender signs exactly
// these, and the receiver refuses a signature that leaves one out.
export function buildRequestComponents(headerNames: ReadonlySet<string>): CoveredComponent[] {
  const names = [
    '@method',
    '@target-uri',
    ...['content-digest', MOVE_TICKET_HEADER, MOVE_PART_HEADER, MOVE_FINISH_HEADER].filter(
      (name) => name === MOVE_TICKET_HEADER || headerNames.has(name),
    ),
  ];

  return names.map((name) => ({ name, isReq: false }));
}
