import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { buildClaimToken } from '../../core/claims/build-claim-token';
import type { StopPart } from '../../core/life/stop/types';
import { isRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import type { Impd } from '../../impd/create-impd';
import { readStoredClaimKey } from '../../platform/db/to-imp-claim';

export function buildCatalogStop(readCore: () => Impd['tableCore']): StopPart {
  return {
    name: 'stop-catalog',
    hooks: {
      requiredStopRows: 'forced',
      beforeStop: (imp, notice) => {
        if (notice.how !== 'forced') {
          return Promise.resolve(null);
        }

        return Promise.resolve(async (joined) => {
          const core = readCore();
          const id = toTagged<ImpID>(imp.id);

          const result = await core.transact(async (trx) => {
            const current = await core.imps.readImp(id, trx);

            const claim = readStoredClaimKey(current?.claim);

            const owner =
              claim === null ? {} : { token: buildClaimToken(claim.feature, claim.key) };

            return core.imps.writeImp(
              trx,
              { id, by: 'impd', ...owner },
              {
                labels: { ...current?.labels, catalog: 'recorded' },
              },
            );
          }, joined);

          invariant(!isRefused(result));
        });
      },
    },
  };
}
