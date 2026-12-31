import type { Trx } from '../../../core/tables/types';
import type { HostCheck } from '../../../core/write-imp/ask';
import { ImpdError } from '../../../platform/errors/impd-error';

export async function requireHostCaller(trx: Trx, by: HostCheck | undefined): Promise<void> {
  if (by === undefined) {
    return;
  }

  const refused = await by(trx);

  if (refused !== null) {
    throw new ImpdError(refused.code, { message: refused.message, data: refused.data });
  }
}
