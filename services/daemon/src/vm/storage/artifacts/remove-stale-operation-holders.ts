import type { ImpQueries } from '../../../platform/db/open-database';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { OPERATION_HOLDER_PREFIX } from './constants';

// A queued operation has not started and an ended one ended without its drop, so neither holds.
export async function removeStaleOperationHolders(db: ImpQueries): Promise<number> {
  const running = db.selectFrom('operations').select('id').where('state', '=', 'running');

  const dropped = await db
    .deleteFrom('file_holds')
    .where('label', 'is', null)
    .where('holder', 'like', `${OPERATION_HOLDER_PREFIX}%`)
    .where((eb) =>
      eb(
        eb.fn('substr', ['holder', eb.val(OPERATION_HOLDER_PREFIX.length + 1)]),
        'not in',
        running,
      ),
    )
    .executeTakeFirst();

  const count = Number(dropped.numDeletedRows);

  if (count > 0) {
    getImpdLogger('artifact').info('dropped {count} holder(s) of operations that are not running', {
      count,
    });
  }

  return count;
}
