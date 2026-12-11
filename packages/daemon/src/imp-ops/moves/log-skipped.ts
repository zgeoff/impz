import type { ImpRecord } from '../../platform/db/list-imps';
import { listLeases } from '../../platform/db/list-leases';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { MoveHeaderDeps } from './read-move-header';

// A set carries the imp's disk, its checkpoints and its header, and nothing of its grants or
// leases, so the move says what stays behind.
export async function logSkipped(
  deps: Pick<MoveHeaderDeps, 'db' | 'grants'>,
  imp: ImpRecord,
  nowMs: number,
): Promise<void> {
  const grants = await deps.grants.listGrantDetails({ kind: 'resolved', imp });
  const leases = await listLeases(deps.db, nowMs, [imp.id]);

  if (grants.length > 0 || leases.length > 0) {
    getImpdLogger('move')
      .with({ imp: imp.name })
      .warning('{grants} grant(s) and {leases} lease(s) do not travel in a move over a set', {
        grants: grants.length,
        leases: leases.length,
      });
  }
}
