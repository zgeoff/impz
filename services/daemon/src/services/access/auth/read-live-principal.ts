import { toSettledResult } from '@zgeoff/std';
import type { Principal } from '../../../platform/caller/types';
import type { ImpQueries } from '../../../platform/db/open-database';
import { isImpdError } from '../../../platform/errors/impd-error';
import { requireLiveCredential } from './require-live-credential';

// The principal as its rows hold it now, or null once its credential is gone or has expired
export async function readLivePrincipal(
  queries: ImpQueries,
  principal: Readonly<Principal>,
  nowMs: number,
): Promise<Principal | null> {
  const current = await toSettledResult(requireLiveCredential(queries, principal, nowMs));

  if (current.status === 'fulfilled') {
    return current.value.principal;
  }

  if (isImpdError(current.reason, 'UNAUTHORIZED') || isImpdError(current.reason, 'FORBIDDEN')) {
    return null;
  }

  throw current.reason;
}
