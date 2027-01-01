import type { CredentialQueries, LiveCredential, Principal } from '../api/types';
import { readLiveCredential } from '../services/access/auth/read-live-credential';
import { requireAnswer } from './require-answer';

export async function requireLiveCredential(
  queries: CredentialQueries,
  principal: Readonly<Principal>,
  nowMs: number,
): Promise<LiveCredential> {
  const live = await readLiveCredential(queries, principal, nowMs);

  return requireAnswer(live);
}
