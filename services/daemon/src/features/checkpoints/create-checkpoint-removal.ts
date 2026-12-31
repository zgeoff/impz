import type { Files } from '../../core/files/types';
import type { StopHooks } from '../../core/life/stop/types';
import type { Refused } from '../../core/tables/refused';
import type { Trx } from '../../core/tables/types';
import type { JoinedTransaction } from '../../platform/db/with-imp-transaction';
import { buildImpHolder } from './build-imp-holder';

interface CheckpointRemovalDeps {
  readonly files: Pick<Files, 'dropFiles'>;
  readonly transact: (
    work: (trx: Trx) => Promise<void>,
    joined?: JoinedTransaction,
  ) => Promise<void | Refused>;
}

// An imp's checkpoints go in the commit that deletes its row, and the pinned ones keep their files.
export function createCheckpointRemoval(
  deps: CheckpointRemovalDeps,
): Pick<StopHooks, 'beforeStop'> {
  return {
    beforeStop: (imp, stop) => {
      if (stop.to !== 'gone') {
        return Promise.resolve(null);
      }

      const hold = { holder: buildImpHolder(imp.id) };

      return Promise.resolve(async (joined) => {
        await deps.transact((trx) => deps.files.dropFiles(trx, hold), joined);
      });
    },
  };
}
