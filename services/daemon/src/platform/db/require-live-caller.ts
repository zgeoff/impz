import type { Principal } from '../principal/types';
import type { ImpQueries } from './open-database';
import { requireLiveCredential } from './require-live-credential';

// A call from impd itself, such as the idle loop or a reconciler, names no caller and skips the
// check.
export async function requireLiveCaller(
  queries: ImpQueries,
  caller: Readonly<Principal> | undefined,
  nowMs: number,
): Promise<void> {
  if (caller !== undefined) {
    await requireLiveCredential(queries, caller, nowMs);
  }
}
