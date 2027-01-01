import type { Principal } from '../../api/types';
import type { ImpQueries } from '../../platform/db/open-database';
import { requireLiveCredential } from './auth/require-live-credential';

// The caller as a target carries it: its ID, and the check of its credential.
export function buildTargetCaller(principal: Readonly<Principal>) {
  return {
    id: principal.id,
    requireLive: (queries: ImpQueries, nowMs: number) =>
      requireLiveCredential(queries, principal, nowMs),
  };
}
