import type { ArtifactHold } from '../../platform/db/write-artifact-hold';
import { writeArtifactHold } from '../../platform/db/write-artifact-hold';
import type { Transactions } from '../tables/create-transactions';
import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import type { Trx } from '../tables/types';

export interface Files {
  readonly holdFiles: (trx: Trx, id: string, hold: ArtifactHold) => Promise<Refused | null>;
  readonly dropFiles: (trx: Trx, hold: ArtifactHold, id?: string) => Promise<void>;
}

export function createFiles(transactions: Pick<Transactions, 'write'>): Files {
  return {
    holdFiles: (trx, id, hold) =>
      transactions.write(trx, async (active) => {
        active.markMutation();

        const result = await writeArtifactHold(active.db, id, hold);

        const refusals = {
          held: null,
          missing: buildRefused('FILES_MISSING', `Files ${id} are missing.`),
          removing: buildRefused('FILES_REMOVING', `Files ${id} are being removed.`),
          'label-taken': buildRefused(
            'LABEL_TAKEN',
            `This holder already uses label ${hold.label}.`,
          ),
        };

        return refusals[result];
      }),

    dropFiles: (trx, hold, id) =>
      transactions.write(trx, async (active) => {
        let query = active.db.deleteFrom('file_holds').where('holder', '=', hold.holder);

        if (hold.label !== undefined) {
          query = query.where('label', '=', hold.label);
        }

        if (id !== undefined) {
          query = query.where('artifact_id', '=', id);
        }

        active.markMutation();

        await query.execute();
      }),
  };
}
