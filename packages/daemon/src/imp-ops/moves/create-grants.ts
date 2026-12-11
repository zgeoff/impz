import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ImpGrants } from '../imp-grants';
import { restoreGrants } from '../imp-import/restore-grants';
import type { MoveHeader } from './move-header';

// Writes the grants of a move's header onto the received imp, and logs each one it does not keep.
// A grant write replaces the one the imp has, so a rerun leaves the same grants.
export async function createGrants(
  deps: Readonly<{ grants: Pick<ImpGrants, 'addGrant'> }>,
  header: MoveHeader,
): Promise<void> {
  const skipped = await restoreGrants(
    deps,
    {
      kind: 'resolved',
      imp: { id: header.imp.id, project: header.imp.project ?? null, name: header.imp.name },
    },
    header.imp,
  );

  for (const grant of skipped) {
    getImpdLogger('move')
      .with({ imp: header.imp.name })
      .warning('grant {secretName} not kept: {reason}', {
        secretName: grant.secret,
        reason: grant.reason,
      });
  }
}
