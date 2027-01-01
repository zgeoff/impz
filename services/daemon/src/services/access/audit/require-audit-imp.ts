import { parseImpRef } from '@impz/api';
import type { Principal } from '../../../api/types';
import {
  buildForbiddenError,
  buildNotFoundError,
} from '../../../platform/errors/build-not-found-error';
import { buildNamedAttributes } from '../build-named-attributes';
import { decide } from '../principal/decide';
import type { CheckedImp } from '../types';
import type { AuditImps } from './types';

// The imp a reference names. A named imp that the caller may not read is NOT_FOUND, as when the
// reference has no imp; so is a reference to none when `mustExist`, for a listing by the imp's ID.
export async function requireAuditImp(
  imps: Pick<AuditImps, 'readImpByRef'>,
  sight: Readonly<{ principal: Principal; nowMs: number }>,
  name: string | undefined,
  mustExist: boolean,
): Promise<CheckedImp | null> {
  if (name === undefined) {
    return null;
  }

  const ref = parseImpRef(name);
  const found = ref === null ? null : await imps.readImpByRef(ref);

  const decision = decide({
    principal: sight.principal,
    scope: 'read',
    target: { on: 'imps', imps: [buildNamedAttributes(name, ref, found)], becomes: null },
    now: sight.nowMs,
  });

  if (decision.allowed) {
    if (mustExist && found === null) {
      throw buildNotFoundError('imp', name);
    }

    return found;
  }

  throw decision.reason === 'imp_out_of_scope'
    ? buildNotFoundError('imp', name)
    : buildForbiddenError(decision.message, decision.reason, decision.closest);
}
