import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpGrants, SkippedGrant } from '../../services/secrets-and-grants/grants/types';
import { readUnkeptReason } from './read-unkept-reason';

// Takes every grant from a received imp whose sender has lost this host's trust with `--grants`
// since the insert, and answers each one. The owner may take that trust back at any time, so it is
// read in the transaction that makes the imp live here.
export async function dropUnkeptGrants(
  grants: Pick<ImpGrants, 'dropCopied'>,
  trx: ImpTransaction,
  impID: string,
  ticket: Readonly<Pick<MoveTicketRow, 'peer_issuer'>>,
): Promise<readonly SkippedGrant[]> {
  const reason = await readUnkeptReason(trx, ticket);

  if (reason === null) {
    return [];
  }

  const secrets = await grants.dropCopied(trx, impID);

  return secrets.map((secret) => ({ secret, reason }));
}
