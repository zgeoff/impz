import type { CredentialQueries, Principal } from '../api/types';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import { readLiveCredential } from '../services/access/auth/read-live-credential';
import { checkAllowed } from '../services/access/principal/check-allowed';

// refuses a caller whose credential ended, or who doesn't manage the host
export async function checkHostManager(
  queries: CredentialQueries,
  principal: Readonly<Principal>,
  nowMs: number,
): Promise<Refused | null> {
  const live = await readLiveCredential(queries, principal, nowMs);

  return isRefused(live) ? live : checkAllowed(live, 'manage', { on: 'host' });
}
