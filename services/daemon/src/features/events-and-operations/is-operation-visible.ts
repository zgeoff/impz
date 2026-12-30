import type { ImpAttributes, PrincipalId } from '@impz/api';
import type { LiveCredential } from '../../platform/db/types';
import type { Access } from '../../services/access/types';

interface OperationSight {
  // the operation's imp, null once it is gone
  readonly imp: Readonly<ImpAttributes> | null;

  // who started the operation, null for impd itself
  readonly startedBy: Readonly<PrincipalId> | null;
}

// Reading an operation needs read on its imp. An operation whose imp is gone shows only to the
// host's owner and to whoever started it.
export function isOperationVisible(
  access: Pick<Access, 'isHostManager' | 'isImpVisible'>,
  viewer: LiveCredential,
  sight: Readonly<OperationSight>,
): boolean {
  const principal = viewer.principal;
  const nowMs = viewer.nowMs;

  if (sight.imp !== null) {
    return access.isImpVisible(principal, sight.imp, 'read', nowMs);
  }

  // a principal with no stable ID may share its ID with another caller
  const hasStarted =
    principal.canOwn &&
    sight.startedBy?.iss === principal.id.iss &&
    sight.startedBy.sub === principal.id.sub;

  return hasStarted || access.isHostManager(principal, nowMs);
}
