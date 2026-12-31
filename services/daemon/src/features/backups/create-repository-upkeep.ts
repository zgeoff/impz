import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { BackupStateFile } from './create-backup-state';
import { isResticLocked } from './restic';
import type { Restic } from './restic';

const DAY_MS = 24 * 60 * 60 * 1000;

// A prune holds restic's exclusive lock, so it runs once a day; a check reads
// packs back from the bucket, so it runs once a week and a part at a time.
const PRUNE_EVERY_MS = DAY_MS;
const CHECK_EVERY_MS = 7 * DAY_MS;
const CHECK_SUBSET = '5%';

// Six ticks of 5 minutes outlast restic's 30 minutes, after which a lock left
// behind is stale and unlock removes it.
const PRUNE_LOCK_TRIES = 6;

interface RepositoryUpkeepDeps {
  readonly restic: Pick<Restic, 'unlock' | 'check' | 'prune'>;
  readonly state: BackupStateFile;

  // off for a key that may not delete
  readonly prunes: boolean;
  readonly now: () => number;
}

interface RepositoryUpkeep {
  readonly runCheck: (subset?: string) => Promise<void>;

  // prunes and checks when each is due
  readonly runDue: () => Promise<void>;

  // tries a prune again that another lock stopped
  readonly retryPrune: () => Promise<void>;
}

// Drops what no backup needs from the repository, and checks that what is left can be read.
export function createRepositoryUpkeep(deps: RepositoryUpkeepDeps): RepositoryUpkeep {
  const readDate = () => new Date(deps.now());
  let pruneLocks = 0;

  const runCheck = async (subset = CHECK_SUBSET): Promise<void> => {
    deps.state.readState();

    await deps.restic.unlock();

    try {
      await deps.restic.check(subset);

      deps.state.writeState({ lastCheckAt: readDate(), lastCheckError: null });
    } catch (error) {
      const message = getErrorMessage(error);

      deps.state.writeState({ lastCheckAt: readDate(), lastCheckError: message });

      getImpdLogger('backup').error('CHECK FAILED, the repository may be damaged: {message}', {
        message,
      });

      throw error;
    }
  };

  const runPrune = async (): Promise<void> => {
    try {
      deps.state.readState();

      await deps.restic.unlock();
      await deps.restic.prune();

      pruneLocks = 0;

      deps.state.writeState({ lastPruneAt: readDate() });
    } catch (error) {
      pruneLocks = isResticLocked(error) ? pruneLocks + 1 : 0;

      getImpdLogger('backup').error('PRUNE FAILED: {error}', { error: getErrorMessage(error) });
    }
  };

  return {
    runCheck,

    runDue: async () => {
      const state = deps.state.readState({ allowUnreadable: true });
      const at = deps.now();

      if (deps.prunes && at - (state.lastPruneAt?.getTime() ?? 0) >= PRUNE_EVERY_MS) {
        pruneLocks = 0;

        await runPrune();
      }

      if (at - (state.lastCheckAt?.getTime() ?? 0) >= CHECK_EVERY_MS) {
        await runCheck().catch(() => {});
      }
    },

    retryPrune: async () => {
      if (pruneLocks > 0 && pruneLocks < PRUNE_LOCK_TRIES) {
        await runPrune();
      }
    },
  };
}
