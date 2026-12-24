import type { ImpAttributes, PrincipalId } from '@impz/api';
import { isHostManager } from '../platform/principal/is-host-manager';
import { isImpVisible } from '../platform/principal/is-imp-visible';
import type { Principal } from '../platform/principal/types';

interface OperationSight {
  // the operation's imp, null once it is gone
  readonly imp: Readonly<ImpAttributes> | null;

  // who started the operation, null for impd itself
  readonly startedBy: Readonly<PrincipalId> | null;
}

// Reading an operation needs read on its imp. An operation whose imp is gone shows only to the
// host's owner and to whoever started it.
export function isOperationVisible(
  principal: Readonly<Principal>,
  sight: Readonly<OperationSight>,
  nowMs: number,
): boolean {
  if (sight.imp !== null) {
    return isImpVisible(principal, sight.imp, 'read', nowMs);
  }

  // a principal with no stable ID may share its ID with another caller
  const hasStarted =
    principal.canOwn &&
    sight.startedBy?.iss === principal.id.iss &&
    sight.startedBy.sub === principal.id.sub;

  return hasStarted || isHostManager(principal, nowMs);
}
