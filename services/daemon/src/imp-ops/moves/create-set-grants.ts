import type { MoveHeader } from '../../features/moves/move-header';
import { logNotKept, removeUnkeptSetGrants } from '../../features/moves/remove-unkept-set-grants';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import type { ClaimToken } from '../../platform/db/types';
import type { ImpGrants } from '../imp-grants';
import { createGrants } from './create-grants';

// A set restores grants only when this host trusts the sender with `--grants`: the move of a set is
// asked of the sender alone, so nobody here has agreed to it otherwise. A grant write replaces the
// one the imp has, so a rerun leaves the same grants.
export async function createSetGrants(
  deps: Readonly<{ db: ImpDatabase; grants: Pick<ImpGrants, 'addGrant' | 'removeClaimedGrants'> }>,
  header: MoveHeader,
  ticket: Pick<MoveTicketRow, 'id' | 'peer_issuer'>,
  token: ClaimToken,
): Promise<void> {
  // a rerun after a restart may find grants that an earlier run wrote while the host trusted the
  // sender with --grants, which this removes and logs
  const unkept = await removeUnkeptSetGrants(deps, header.imp, ticket, { token });

  if (unkept.kind === 'kept') {
    await createGrants(deps, header, token);

    return;
  }

  for (const secret of listGrantSecrets(header.imp)) {
    if (!unkept.secrets.includes(secret)) {
      logNotKept(header.imp.name, secret, unkept.reason);
    }
  }
}

function listGrantSecrets(imp: Readonly<MoveHeader['imp']>): string[] {
  return [
    ...imp.grants,
    ...imp.filteredGrants.map((grant) => grant.secret),
    ...imp.scopedGrants.map((grant) => grant.secret),
  ];
}
