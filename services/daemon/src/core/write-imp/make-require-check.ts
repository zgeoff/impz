import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import type { Transactions } from '../tables/create-transactions';
import type { ImpID, Trx } from '../tables/types';
import type { RequireCheck } from './ask';
import type { Imp } from './imp';

interface CheckCore {
  readonly transact: Transactions['transact'];
  readonly readImp: (id: ImpID, trx: Trx) => Promise<Imp | null>;
}

export function makeRequireCheck(core: CheckCore): RequireCheck {
  return async (id, by, reference) => {
    const refused = await core.transact(async (trx) => {
      const imp = await core.readImp(id, trx);

      if (imp === null) {
        throw buildNotFoundError('imp', reference);
      }

      return by(trx, imp);
    });

    if (refused !== null) {
      throw new ImpdError(refused.code, { message: refused.message, data: refused.data });
    }
  };
}
