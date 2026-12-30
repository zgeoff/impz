import type { MoveHeader } from '../../features/moves/move-header';
import { grantsCopyPart } from '../../platform/db/create-checked-grant';
import { restoreGrants } from '../../platform/db/restore-grants';
import type { ClaimToken } from '../../platform/db/types';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ImpGrants } from '../imp-grants';

export async function createGrants(
  deps: Readonly<{ grants: Pick<ImpGrants, 'addGrant'> }>,
  header: MoveHeader,
  token: ClaimToken,
): Promise<void> {
  const carried = grantsCopyPart.pick('same', header.imp).value;

  if (carried === null) {
    return;
  }

  const skipped = await restoreGrants(
    {
      grants: {
        addGrant: (target, secret, authority, options) =>
          deps.grants.addGrant(target, secret, authority, { ...options, claimToken: token }),
      },
    },
    {
      kind: 'resolved',
      imp: { id: header.imp.id, project: header.imp.project ?? null, name: header.imp.name },
    },
    carried,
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
