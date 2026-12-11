import { readTrustedIssuer } from '../../platform/db/list-trusted-issuers';
import type { ImpDatabase } from '../../platform/db/open-database';
import { removeImpGrants } from '../../platform/db/remove-imp-grants';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ImpGrants } from '../imp-grants';
import { createGrants } from './create-grants';
import type { MoveHeader } from './move-header';

// Writes the grants of a set's header onto the received imp, and logs each one it does not keep. A set restores them only when this host trusts the sender with `--grants`: the move of a set is asked
// of the sender alone, so nobody here has agreed to it otherwise. A grant write replaces the
// one the imp has, so a rerun leaves the same grants.
export async function createSetGrants(
  deps: Readonly<{ db: ImpDatabase; grants: Pick<ImpGrants, 'addGrant'> }>,
  header: MoveHeader,
  peerIssuer: string | null,
): Promise<void> {
  const sender = peerIssuer === null ? null : await readTrustedIssuer(deps.db, peerIssuer);

  if (sender?.isGrantsKept !== true) {
    const reason =
      sender === null
        ? 'the sender is not a trusted host here; trust it with impz host trust <name> --key <file> --grants, or grant again'
        : `host ${sender.name} is trusted without --grants; run impz host trust ${sender.name} --key <file> --grants on this host, repeating its --url if it has one, or grant again`;

    // a rerun after a restart may find grants that an earlier run wrote while the host trusted
    // the sender with --grants
    await removeImpGrants(deps.db, header.imp.id);

    for (const secret of listGrantSecrets(header.imp)) {
      logNotKept(header.imp.name, secret, reason);
    }

    return;
  }

  await createGrants(deps, header);
}

function listGrantSecrets(imp: Readonly<MoveHeader['imp']>): string[] {
  return [
    ...imp.grants,
    ...imp.filteredGrants.map((grant) => grant.secret),
    ...imp.scopedGrants.map((grant) => grant.secret),
  ];
}

function logNotKept(impName: string, secretName: string, reason: string): void {
  getImpdLogger('move')
    .with({ imp: impName })
    .warning('grant {secretName} not kept: {reason}', { secretName, reason });
}
