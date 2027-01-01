import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { buildInvalidStateError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { listColdBoots } from '../state/list-cold-boots';

export async function readNotAwakeError(
  db: ImpQueries,
  imp: Readonly<Pick<ImpRecord, 'id' | 'state'>>,
): Promise<Error> {
  const error = buildInvalidStateError(imp.state, ['running'], 'attach without a wake to');

  if (imp.state === 'creating') {
    return error;
  }

  const coldBoots = await listColdBoots(db, imp.id);

  return new ImpdError('INVALID_STATE', {
    message: error.message,
    data: { state: imp.state, allowed: ['running'], coldBoots },
  });
}
