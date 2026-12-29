import { parseImpRef } from '@impz/api';
import type { Principal } from '../../../platform/caller/types';
import type { ImpRecord } from '../../../platform/db/list-imps';
import {
  buildForbiddenError,
  buildNotFoundError,
} from '../../../platform/errors/build-not-found-error';
import { buildNamedAttributes } from '../build-named-attributes';
import { decide } from '../principal/decide';

interface AuditImpReader {
  readonly readImpRecord: (name: string) => Promise<ImpRecord | undefined>;
}

// The imp a reference names. A named imp that the caller may not read is NOT_FOUND, as when the
// reference has no imp; so is a reference to none when `mustExist`, for a listing by the imp's ID.
export async function requireAuditImp(
  deps: AuditImpReader,
  sight: Readonly<{ principal: Principal; nowMs: number }>,
  name: string | undefined,
  mustExist: boolean,
): Promise<ImpRecord | undefined> {
  if (name === undefined) {
    return undefined;
  }

  const record = await deps.readImpRecord(name);

  const decision = decide({
    principal: sight.principal,
    scope: 'read',
    target: {
      on: 'imps',
      imps: [buildNamedAttributes(name, parseImpRef(name), record)],
      becomes: null,
    },
    now: sight.nowMs,
  });

  if (decision.allowed) {
    if (mustExist && record === undefined) {
      throw buildNotFoundError('imp', name);
    }

    return record;
  }

  throw decision.reason === 'imp_out_of_scope'
    ? buildNotFoundError('imp', name)
    : buildForbiddenError(decision.message, decision.reason, decision.closest);
}
