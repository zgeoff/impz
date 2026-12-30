import type { ImpDatabase } from '../../platform/db/open-database';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import { ImpdError } from '../../platform/errors/impd-error';
import { hashSecret } from '../../platform/secrets/hash-secret';
import { parseOpaqueToken } from '../../platform/secrets/parse-opaque-token';
import { MOVE_TICKET_PREFIX } from './build-ticket-header';

// The id and the secret's hash of a ticket that a receiver answered, or a refusal when the token is
// malformed or its id is one that this host uses already
export async function requireFreshMoveTicket(
  db: ImpDatabase,
  issuer: string,
  token: string,
): Promise<{ readonly id: string; readonly secretSha256: string }> {
  const ticket = parseOpaqueToken(MOVE_TICKET_PREFIX, token);

  if (ticket === null) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `${issuer} answered with a ticket that is not <id>.<secret>`,
    });
  }

  const set = await db
    .selectFrom('set_indexes')
    .select('name')
    .where('name', '=', `move/${ticket.id}`)
    .executeTakeFirst();

  const history = await db
    .selectFrom('move_handovers')
    .select('ticket_id')
    .where('ticket_id', '=', ticket.id)
    .executeTakeFirst();

  if (
    (await readSendTicket(db, ticket.id)) !== undefined ||
    set !== undefined ||
    history !== undefined
  ) {
    throw new ImpdError('CONFLICT', {
      message: `${issuer} chose a ticket id that this host uses already`,
    });
  }

  return { id: ticket.id, secretSha256: hashSecret(ticket.secret).toString('hex') };
}
