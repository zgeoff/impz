import { buildNotFoundRefusal } from '../errors/build-not-found-refusal';
import { withImpSavepoint } from '../rows/with-imp-transaction';
import type { Transactions } from '../tables/create-transactions';
import type { ImpID, Trx } from '../tables/types';
import type { CheckAsk } from './ask';
import type { Imp } from './imp';

interface CheckCore {
  readonly transact: Transactions['transact'];
  readonly readImp: (id: ImpID, trx: Trx) => Promise<Imp | null>;
}

export function makeCheckAsk(core: CheckCore): CheckAsk {
  return (id, by, reference, within) => {
    const check = async (trx: Trx) => {
      const imp = await core.readImp(id, trx);

      return imp === null ? buildNotFoundRefusal('imp', reference) : by(trx, imp);
    };

    return within === undefined
      ? core.transact(check)
      : withImpSavepoint(within, (joined) => core.transact(check, joined));
  };
}
