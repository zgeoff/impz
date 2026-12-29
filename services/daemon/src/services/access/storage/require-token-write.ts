import type { Trx } from '../../../core/tables/types';
import { ImpdError } from '../../../platform/errors/impd-error';
import type { AccessTables, TokenWriteCheck } from './types';

export async function requireTokenWrite(
  storage: AccessTables,
  trx: Trx,
  check: TokenWriteCheck | undefined,
): Promise<void> {
  if (check === undefined) {
    return;
  }

  if (typeof check === 'function') {
    await check(storage.readLegacyQueries(trx));

    return;
  }

  const refused = await check.by(trx);

  if (refused !== null) {
    throw new ImpdError(refused.code, { message: refused.message, data: refused.data });
  }
}
