import type { MoveHeader } from '../../features/moves/move-header';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ImpGrants } from '../imp-grants';
import { restoreGrants } from '../imp-import/restore-grants';

export async function createGrants(
  deps: Readonly<{ grants: Pick<ImpGrants, 'addGrant'> }>,
  header: MoveHeader,
  ticket: string,
): Promise<void> {
  const skipped = await restoreGrants(
    {
      grants: {
        addGrant: (target, secret, authority, options) =>
          deps.grants.addGrant(target, secret, authority, { ...options, receivingTicket: ticket }),
      },
    },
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
