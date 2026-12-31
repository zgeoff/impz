import { getErrorMessage } from '@impz/shared';
import type { Files, Holder, Holds } from '../../core/files/types';
import type { StopHooks, StopWrite } from '../../core/life/stop/types';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { FilesID, Trx } from '../../core/tables/types';
import type { HeldImp, LogForImp } from './types';

export interface WatchdogFilesDeps {
  readonly holds: Holds;
  readonly files: Pick<Files, 'dropFiles' | 'listFiles'> & {
    readonly dropUnlistedFiles: (
      trx: Trx,
      holder: Holder,
      keptIDs: readonly FilesID[],
    ) => Promise<void>;
  };
  readonly transact: (
    work: (trx: Trx) => Promise<void>,
    joined?: Parameters<StopWrite>[0],
  ) => Promise<void | Refused>;
  readonly log: LogForImp;
}

interface WatchdogFiles {
  // never throws, so the restart goes on
  readonly keepMemory: (held: HeldImp) => Promise<void>;

  // the ID of the newest kept files, by the ID of their imp
  readonly readKept: () => Promise<ReadonlyMap<string, FilesID>>;
  readonly hooks: Pick<StopHooks, 'beforeStop'>;
}

export function createWatchdogFiles(deps: WatchdogFilesDeps): WatchdogFiles {
  return {
    keepMemory: async (held) => {
      const holder = deps.holds.buildHolder(held.id);
      const log = deps.log(held.name);

      const logFailure = (error: string) => {
        log.warn('the watchdog failed to keep its memory: {error}', { error });
      };

      try {
        const kept = await held.capture({ holder });

        if (isRefused(kept)) {
          logFailure(kept.message);

          return;
        }

        log.info('the watchdog kept its disk as {files} and its memory as {memory}', {
          files: kept.id,
          memory: kept.memoryID,
        });

        await deps.transact((trx) =>
          deps.files.dropUnlistedFiles(trx, holder, [kept.id, kept.memoryID]),
        );
      } catch (error) {
        logFailure(getErrorMessage(error));
      }
    },
    readKept: async () => {
      const saved = await deps.files.listFiles({ kind: 'watchdog' });

      // the oldest come first, so the newest of an imp stays
      return new Map(
        saved.flatMap((files) =>
          files.holds
            .filter((hold) => hold.feature === 'watchdog')
            .map((hold) => [hold.key, files.id] as const),
        ),
      );
    },
    hooks: {
      // The files go in the commit that deletes the imp, so a kill of impd right after it leaves
      // none.
      beforeStop: (imp, stop) => {
        if (stop.to !== 'gone') {
          return Promise.resolve(null);
        }

        const hold = { holder: deps.holds.buildHolder(imp.id) };

        return Promise.resolve(async (joined) => {
          await deps.transact((trx) => deps.files.dropFiles(trx, hold), joined);
        });
      },
    },
  };
}
