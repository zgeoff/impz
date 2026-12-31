import { toTagged } from '@zgeoff/std';
import { ImpClaimError } from '../core/claims/imp-claim-error';
import type { openTableCore } from '../core/tables/open-table-core';
import { isRefused } from '../core/tables/refused';
import type { ImpID } from '../core/tables/types';
import type { ImpWriter } from '../core/write-imp/imp-writer';
import type { ClaimToken } from '../platform/db/types';
import { withImpSavepoint } from '../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import type { NewImpPolicy, WriteNewImpPolicy } from '../services/network-policy/types';

export type NewPolicyCore = Pick<Awaited<ReturnType<typeof openTableCore>>, 'transact'> & {
  readonly imps: Pick<ImpWriter, 'writeImp'>;
};

// Writes what a new imp may reach inside the transaction that makes the imp, so neither commits
// without the other.
export function createNewPolicyWriter(core: NewPolicyCore, writeNewImpPolicy: WriteNewImpPolicy) {
  return (
    connection: ImpTransaction,
    impID: string,
    chosen: NewImpPolicy,
    token?: ClaimToken,
  ): Promise<void> =>
    withImpSavepoint(connection, async (joined) => {
      const answer = await core.transact(async (trx) => {
        const imp = await core.imps.writeImp(
          trx,
          { id: toTagged<ImpID>(impID), by: 'impd', ...(token !== undefined && { token }) },
          {},
        );

        return isRefused(imp) ? imp : writeNewImpPolicy(trx, imp, chosen);
      }, joined);

      if (isRefused(answer)) {
        throw new ImpClaimError(answer);
      }
    });
}
