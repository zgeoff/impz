import type { CredentialQueries, Principal } from '../api/types';
import { checkAllowed } from '../services/access/principal/check-allowed';
import { requireAnswer } from './require-answer';
import { requireLiveCredential } from './require-live-credential';

export async function requireHostManager(
  queries: CredentialQueries,
  principal: Readonly<Principal>,
  nowMs: number,
): Promise<void> {
  const live = await requireLiveCredential(queries, principal, nowMs);

  requireAnswer(checkAllowed(live, 'manage', { on: 'host' }));
}
