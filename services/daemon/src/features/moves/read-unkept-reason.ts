import { readTrustedIssuer } from '../../platform/db/list-trusted-issuers';
import type { ImpQueries } from '../../platform/db/open-database';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';

// Why this host keeps no grant of an imp that the ticket's sender moves here, or null when it keeps
// them. A set keeps its grants only while this host trusts the sender with `--grants`: the move of a
// set is asked of the sender alone, so nobody here has agreed to it otherwise.
export async function readUnkeptReason(
  db: ImpQueries,
  ticket: Readonly<Pick<MoveTicketRow, 'peer_issuer'>>,
): Promise<string | null> {
  const sender =
    ticket.peer_issuer === null ? null : await readTrustedIssuer(db, ticket.peer_issuer);

  if (sender === null) {
    return 'the sender is not a trusted host here; trust it with impz hosts trust <name> --key <file> --grants, or grant again';
  }

  return sender.isGrantsKept
    ? null
    : `host ${sender.name} is trusted without --grants; run impz hosts trust ${sender.name} --key <file> --grants on this host, repeating its --url if it has one, or grant again`;
}
