import { listColdBoots } from '../../platform/db/list-cold-boots';
import type { ImpRecord } from '../../platform/db/list-imps';
import { buildInvalidStateError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import type { ImpHost } from './imp-context';

export async function readNotAwakeError(context: ImpHost, imp: ImpRecord): Promise<Error> {
  const error = buildInvalidStateError(imp.state, ['running'], 'attach without a wake to');

  if (imp.state === 'creating') {
    return error;
  }

  const coldBoots = await listColdBoots(context.db, imp.id);

  return new ImpdError('INVALID_STATE', {
    message: error.message,
    data: { state: imp.state, allowed: ['running'], coldBoots },
  });
}
