import { withImpSavepoint } from '../../platform/db/with-imp-transaction';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import type { Transactions } from '../tables/create-transactions';
import { buildRefused } from '../tables/refused';
import type { ImpID, Trx } from '../tables/types';
import type { RequireCheck } from './ask';
import type { Imp } from './imp';

interface CheckCore {
  readonly transact: Transactions['transact'];
  readonly readImp: (id: ImpID, trx: Trx) => Promise<Imp | null>;
}

export function makeRequireCheck(core: CheckCore): RequireCheck {
  return async (id, by, reference, within) => {
    const check = async (trx: Trx) => {
      const imp = await core.readImp(id, trx);

      if (imp === null) {
        return buildRefused('NOT_FOUND', buildNotFoundError('imp', reference).message, {
          kind: 'imp',
          name: reference,
        });
      }

      return by(trx, imp);
    };

    const refused = await (within === undefined
      ? core.transact(check)
      : withImpSavepoint(within, (joined) => core.transact(check, joined)));

    if (refused !== null) {
      throw new ImpdError(refused.code, { message: refused.message, data: refused.data });
    }
  };
}
