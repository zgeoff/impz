import type { LiveCredential, Principal } from '../../api/types';
import type { TargetCaller } from '../../platform/db/read-imp-by-target';
import { requireLiveCredential } from './auth/require-live-credential';

// The caller as a target carries it: its ID, and the check of its credential.
export function buildTargetCaller(principal: Readonly<Principal>): TargetCaller<LiveCredential> {
  return {
    id: principal.id,
    requireLive: (queries, nowMs) => requireLiveCredential(queries, principal, nowMs),
  };
}
