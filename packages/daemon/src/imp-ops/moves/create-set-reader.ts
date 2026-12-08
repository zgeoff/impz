import type { ImpQueries } from '../../platform/db/open-database';
import { listOpenMoveSends } from '../../platform/db/read-move-send';
import { hashSecret } from '../../platform/secrets/hash-secret';
import type { OpaqueToken } from '../../platform/secrets/parse-opaque-token';
import { parseOpaqueToken } from '../../platform/secrets/parse-opaque-token';
import { MOVE_TICKET_PREFIX, isSameHash } from './build-ticket-header';
import type { SetReader } from './types';

// a ticket lives this long, and so does the read of the set that it names
export const SET_READ_TTL_MS = 24 * 60 * 60 * 1000;

// What a signed read of a set needs: the set that a ticket names and the one issuer that may read
// it. A host reads the sets that its own open sends hold, so a ticket that no send carries reads
// nothing.
export function createSetReader(
  db: ImpQueries,
): (ticket: OpaqueToken) => Promise<SetReader | null> {
  return async (ticket) => {
    const sends = await listOpenMoveSends(db);

    const found = sends.find((send) => {
      const held = parseOpaqueToken(MOVE_TICKET_PREFIX, send.ticket ?? '');

      return (
        held?.id === ticket.id &&
        isSameHash(
          hashSecret(held.secret).toString('hex'),
          hashSecret(ticket.secret).toString('hex'),
        )
      );
    });

    if (found === undefined || found.peer_issuer === null) {
      return null;
    }

    return {
      setName: `move/${ticket.id}`,
      issuer: found.peer_issuer,
      expiresAtMs: found.created_at + SET_READ_TTL_MS,
    };
  };
}
