import type { Imps } from '../../imps/imps/imp-service';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { removeMoveSend } from '../../platform/db/read-move-send';
import { isImpdError } from '../../platform/errors/impd-error';

// Removes the copy a send left on this host once the target committed, and the send's record.
// A copy that is gone already is no failure.
export async function removeSentCopy(
  deps: Readonly<{ db: ImpDatabase; imps: Pick<Imps, 'destroyImp'> }>,
  imp: ImpRecord,
): Promise<void> {
  try {
    await deps.imps.destroyImp({ kind: 'resolved', imp }, { isMove: true });
  } catch (error) {
    if (!isImpdError(error, 'NOT_FOUND')) {
      throw error;
    }
  }

  await removeMoveSend(deps.db, imp.id);
}
