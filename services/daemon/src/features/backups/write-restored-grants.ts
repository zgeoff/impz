import { formatImpRef } from '@impz/api';
import { buildAddGrantError } from '../../platform/db/build-add-grant-error';
import { createCheckedGrant } from '../../platform/db/create-checked-grant';
import type { ImpRecord } from '../../platform/db/list-imps';
import { restoreGrants } from '../../platform/db/restore-grants';
import type { SkippedGrant } from '../../platform/db/restore-grants';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

// Grants the imp its secrets by name, in the transaction that writes its row, and returns those that
// this host refuses
export function writeRestoredGrants(
  trx: ImpTransaction,
  imp: ImpRecord,
  grants: Parameters<typeof restoreGrants>[2],
): Promise<SkippedGrant[]> {
  return restoreGrants(
    {
      grants: {
        addGrant: async (_target, secretName, authority, options) => {
          const outcome = await createCheckedGrant(trx, {
            ...options,
            secretName,
            authority: authority ?? null,
            impId: imp.id,
          });

          if (outcome.kind !== 'granted') {
            throw buildAddGrantError(formatImpRef(imp), secretName, outcome);
          }
        },
      },
    },
    { kind: 'resolved', imp },
    grants,
  );
}
