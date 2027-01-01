import type { CredentialQueries, Principal } from '../api/types';
import { requireLiveCredential } from './require-live-credential';

// The caller as a target carries it: its ID, and the check of its credential.
export function buildTargetCaller(principal: Readonly<Principal>) {
  return {
    id: principal.id,
    requireLive: (queries: CredentialQueries, nowMs: number) =>
      requireLiveCredential(queries, principal, nowMs),
  };
}
