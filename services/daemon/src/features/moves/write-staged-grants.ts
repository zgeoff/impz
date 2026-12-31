import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import type { ClaimToken } from '../../platform/db/types';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpGrants, SkippedGrant } from '../../services/secrets-and-grants/grants/types';
import type { MoveHeader } from './move-header';
import { readUnkeptReason } from './read-unkept-reason';

interface StagedGrantDeps {
  readonly grants: Pick<ImpGrants, 'writeCopied'>;
  readonly token: ClaimToken;
}

// Gives a staged imp the grants of its header, in the transaction that inserts it. Answers each one
// that this host doesn't keep.
export async function writeStagedGrants(
  deps: Readonly<StagedGrantDeps>,
  trx: ImpTransaction,
  imp: Readonly<MoveHeader['imp']>,
  ticket: Readonly<Pick<MoveTicketRow, 'peer_issuer'>>,
): Promise<readonly SkippedGrant[]> {
  const reason = await readUnkeptReason(trx, ticket);

  return reason === null
    ? deps.grants.writeCopied(trx, imp.id, imp, deps.token)
    : [
        ...imp.grants,
        ...imp.filteredGrants.map((grant) => grant.secret),
        ...imp.scopedGrants.map((grant) => grant.secret),
      ].map((secret) => ({ secret, reason }));
}
