import { formatImpRef } from '@impz/api';
import { toSettledResult } from '@zgeoff/std';
import { buildAddGrantError } from '../../platform/db/build-add-grant-error';
import { createCheckedGrant } from '../../platform/db/create-checked-grant';
import type { ImpRecord } from '../../platform/db/list-imps';
import { restoreGrants } from '../../platform/db/restore-grants';
import type { SkippedGrant } from '../../platform/db/restore-grants';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

// Grants the imp its secrets by name, in the transaction that writes its row, and returns those that
// this host refuses. A write that fails is no refusal, and fails the transaction.
export async function writeRestoredGrants(
  trx: ImpTransaction,
  imp: ImpRecord,
  grants: Parameters<typeof restoreGrants>[2],
): Promise<SkippedGrant[]> {
  const faults: unknown[] = [];

  const skipped = await restoreGrants(
    {
      grants: {
        addGrant: async (_target, secretName, authority, options) => {
          const written = await toSettledResult(
            createCheckedGrant(trx, {
              ...options,
              secretName,
              authority: authority ?? null,
              impId: imp.id,
            }),
          );

          if (written.status === 'rejected') {
            faults.push(written.reason);
            throw written.reason;
          }

          if (written.value.kind !== 'granted') {
            throw buildAddGrantError(formatImpRef(imp), secretName, written.value);
          }
        },
      },
    },
    { kind: 'resolved', imp },
    grants,
  );

  if (faults.length > 0) {
    throw faults[0];
  }

  return skipped;
}
