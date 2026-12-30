import invariant from 'tiny-invariant';
import type { MoveClaims } from '../../features/moves/move-claims';
import { buildMoveStartClaimKey } from '../../platform/db/build-move-start-claim-key';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readOpenSendTicket, readSendTicket } from '../../platform/db/read-send-ticket';
import { toMoveClaim } from '../../platform/db/to-move-claim';
import { ImpdError } from '../../platform/errors/impd-error';
import { hashSecret } from '../../platform/secrets/hash-secret';
import { parseOpaqueToken } from '../../platform/secrets/parse-opaque-token';
import { MOVE_TICKET_PREFIX } from './build-ticket-header';
import type { PeerSigner } from './peer-signer';
import { requirePeerIssuer } from './require-peer-issuer';
import { withSendTicketTransaction } from './with-send-ticket-transaction';

// a ticket lives this long, and so does the read of the set that it names
const SEND_TICKET_TTL_MS = 24 * 60 * 60 * 1000;

interface RecordDeps {
  readonly claims: Pick<MoveClaims, 'writeClaim'>;
  readonly db: ImpDatabase;
  readonly signer: Pick<PeerSigner, 'readIssuer'>;
  readonly now: () => number;
}

export interface SendTicketInput {
  readonly impId: string;

  // the issuer of the receiver, which this host trusts
  readonly peerIssuer: string;

  // the plaintext ticket that the receiver minted
  readonly ticket: string;
}

// What a send records of a ticket that the receiver minted: its id and the hash of its secret, so
// the secret itself never reaches this host's records
export interface HashedSendTicketInput {
  readonly operationId?: string;
  readonly impId: string;
  readonly peerIssuer: string;
  readonly ticketId: string;
  readonly secretSha256: string;
}

// recordSendTicketHash for the plaintext ticket that the receiver minted
export async function recordSendTicket(
  deps: RecordDeps,
  input: Readonly<SendTicketInput>,
): Promise<void> {
  const ticket = parseOpaqueToken(MOVE_TICKET_PREFIX, input.ticket);

  if (ticket === null) {
    throw new ImpdError('BAD_REQUEST', { message: 'the move ticket is not <id>.<secret>' });
  }

  await recordSendTicketHash(deps, {
    impId: input.impId,
    peerIssuer: input.peerIssuer,
    ticketId: ticket.id,
    secretSha256: hashSecret(ticket.secret).toString('hex'),
  });
}

// Opens the sender's record of a move: the hash of a receiver's ticket, for an imp that is already
// `sending` and whose set `move/<ticketId>` is published to `peer` under its own holder.
export async function recordSendTicketHash(
  deps: RecordDeps,
  input: Readonly<HashedSendTicketInput>,
): Promise<void> {
  const ticket = { id: input.ticketId, secretSha256: input.secretSha256 };

  const issuer = await requirePeerIssuer(deps.signer, input.peerIssuer);

  const setName = `move/${ticket.id}`;

  await withSendTicketTransaction(deps, async (trx, issuedAt) => {
    const imp = await readImpById(trx, input.impId);

    if (imp === undefined) {
      throw new ImpdError('NOT_FOUND', { message: `no imp ${input.impId} to send` });
    }

    const key =
      input.operationId === undefined
        ? `orphan-start/${imp.id}`
        : buildMoveStartClaimKey(input.operationId, ticket.id);

    if (toMoveClaim(imp.claim)?.key !== key) {
      throw new ImpdError('CONFLICT', {
        message: `imp ${input.impId} is not marked sending: a ticket needs a stopped imp that a send marked`,
      });
    }

    if (
      (await readOpenSendTicket(trx, imp.id)) !== undefined ||
      (await readSendTicket(trx, ticket.id)) !== undefined ||
      (await trx
        .selectFrom('move_handovers')
        .select('ticket_id')
        .where('ticket_id', '=', ticket.id)
        .executeTakeFirst()) !== undefined
    ) {
      throw new ImpdError('CONFLICT', {
        message: `imp ${input.impId} has a ticket already`,
      });
    }

    const index = await trx
      .selectFrom('set_indexes')
      .select('holder')
      .where('name', '=', setName)
      .executeTakeFirst();

    if (index?.holder !== `set:${setName}`) {
      throw new ImpdError('PRECONDITION_FAILED', {
        message: `the set ${setName} is not published to peer under its holder`,
      });
    }

    const inserted = await trx
      .insertInto('move_send_tickets')
      .values({
        id: ticket.id,
        secret_sha256: ticket.secretSha256,
        imp_id: imp.id,
        imp_name: imp.name,
        imp_project: imp.project,
        peer_issuer: issuer,
        set_name: setName,
        phase: 'open',
        issued_at: issuedAt,
        expires_at: issuedAt + SEND_TICKET_TTL_MS,
        done_requested_at: null,
        done_at: null,
      })
      .executeTakeFirst();

    invariant(inserted.numInsertedOrUpdatedRows === 1n, `ticket ${ticket.id}: it was not recorded`);

    await deps.claims.writeClaim(trx, imp, key, `leaving/${ticket.id}`);
  });
}
