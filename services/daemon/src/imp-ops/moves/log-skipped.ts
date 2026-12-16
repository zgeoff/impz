import type { ImpRecord } from '../../platform/db/list-imps';
import { listLeases } from '../../platform/db/list-leases';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { MoveHeaderDeps } from './read-move-header';

// A set carries the imp's disk, its checkpoints and its header, with its grants, and nothing of its
// leases, so the move says what stays behind.
export async function logSkipped(
  deps: Pick<MoveHeaderDeps, 'db'>,
  imp: ImpRecord,
  nowMs: number,
): Promise<void> {
  const leases = await listLeases(deps.db, nowMs, [imp.id]);

  if (leases.length > 0) {
    getImpdLogger('move')
      .with({ imp: imp.name })
      .warning('{leases} lease(s) do not travel in a move over a set', {
        leases: leases.length,
      });
  }
}
