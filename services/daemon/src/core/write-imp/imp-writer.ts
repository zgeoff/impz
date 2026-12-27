import type { Refused } from '../tables/refused';
import type { Trx } from '../tables/types';
import type { Ask } from './ask';
import type { Claim, ClaimToken } from './claim';
import type { ImpChange, WritableImp } from './imp';

type ClaimAsk = Ask & { readonly token: ClaimToken };

type ClaimChange = ImpChange & { readonly claim: Claim | null };

export interface ImpWriter {
  // An empty change only checks. A claim change needs its token and expires earlier proofs
  // in this transaction. The new proof permits no writes under a removal-only claim.
  readonly writeImp: {
    (trx: Trx, ask: Ask | WritableImp, change: ImpChange): Promise<WritableImp | Refused>;
    (trx: Trx, ask: ClaimAsk, change: ClaimChange): Promise<WritableImp | Refused>;
  };
}
