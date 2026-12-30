import type { ClaimToken } from '../../core/write-imp/claim';
import type { ImpRightsTarget, RemoveClaimedGrants } from '../../platform/db/imp-rights-writer';
import { readTrustedIssuer } from '../../platform/db/list-trusted-issuers';
import type { ImpQueries } from '../../platform/db/open-database';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import type { JoinedTransaction } from '../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../platform/process/get-impd-logger';

type UnkeptSetGrants =
  | { readonly kind: 'kept' }
  | { readonly kind: 'removed'; readonly reason: string; readonly secrets: readonly string[] };

// A set keeps its imp's grants only while this host trusts the sender with `--grants`. Otherwise
// this removes every grant the received imp holds and logs each one it removed, so a rerun that
// finds none logs nothing.
export async function removeUnkeptSetGrants(
  deps: Readonly<{
    db: ImpQueries;
    grants: { readonly removeClaimedGrants: RemoveClaimedGrants };
  }>,
  imp: Readonly<ImpRightsTarget>,
  ticket: Pick<MoveTicketRow, 'id' | 'peer_issuer'>,
  access: Readonly<{ token: ClaimToken; joined?: JoinedTransaction }>,
): Promise<UnkeptSetGrants> {
  const sender =
    ticket.peer_issuer === null ? null : await readTrustedIssuer(deps.db, ticket.peer_issuer);

  if (sender?.isGrantsKept === true) {
    return { kind: 'kept' };
  }

  const reason =
    sender === null
      ? 'the sender is not a trusted host here; trust it with impz hosts trust <name> --key <file> --grants, or grant again'
      : `host ${sender.name} is trusted without --grants; run impz hosts trust ${sender.name} --key <file> --grants on this host, repeating its --url if it has one, or grant again`;

  const secrets = await deps.grants.removeClaimedGrants(imp, access.token, access.joined);

  if (access.joined === undefined) {
    for (const secret of secrets) {
      logNotKept(imp.name, secret, reason);
    }
  }

  return { kind: 'removed', reason, secrets };
}

export function logNotKept(impName: string, secretName: string, reason: string): void {
  getImpdLogger('move')
    .with({ imp: impName })
    .warning('grant {secretName} not kept: {reason}', { secretName, reason });
}
