import type { ImpQueries } from '../../../platform/db/open-database';

const OPERATION_HOLDER_PREFIX = 'operation:';

// Runs at startup before the runner resumes anything, so every operation that is still open is one
// that the restart cut and that recovery will end itself. The holder of any other operation is
// stale: its operation ended, or never reached its end here. Returns how many it dropped.
export async function removeStaleOperationHolders(db: ImpQueries): Promise<number> {
  const open = db.selectFrom('operations').select('id').where('state', 'in', ['queued', 'running']);

  const dropped = await db
    .deleteFrom('artifact_holders')
    .where('holder', 'like', `${OPERATION_HOLDER_PREFIX}%`)
    .where((eb) =>
      eb(eb.fn('substr', ['holder', eb.val(OPERATION_HOLDER_PREFIX.length + 1)]), 'not in', open),
    )
    .executeTakeFirst();

  return Number(dropped.numDeletedRows);
}
