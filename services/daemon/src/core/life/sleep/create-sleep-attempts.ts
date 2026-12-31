import { getErrorMessage } from '@impz/shared';
import { readImpById } from '../../../platform/db/list-imps';
import type { ImpRecord } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { TryResult } from '../../../platform/process/keyed-mutex';
import { isDiskFullError } from '../../../vm/storage/disk-full-error';
import { buildRefused, isRefused } from '../../tables/refused';
import type { Refused } from '../../tables/refused';
import type { HeldRecord } from '../../turns/types';
import type { YoungGuestWait } from './types';

export interface SleepAttempt {
  readonly id: string;

  // what asks for the sleep, for the event
  readonly why: string;

  // The last use that the caller saw, which a later one outdates. With null, the imp sleeps however
  // recently it was used, and however young its guest is.
  readonly lastUseMs: number | null;
}

interface SleepAttemptsDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;

  // takes the imp's turn only when nobody has it or waits for it
  readonly tryWithImp: <T>(
    id: string,
    work: (imp: HeldRecord | undefined) => Promise<T>,
  ) => Promise<TryResult<T>>;

  readonly countUses: (id: string) => number;

  // asks the parts of impd first, any of which may refuse a sleep that nobody asked for
  readonly sleepImp: (
    imp: HeldRecord,
    how: 'ifUnused' | 'shutdown',
    reason: string,
    youngGuest?: YoungGuestWait,
  ) => Promise<HeldRecord | Refused>;
}

export interface SleepAttempts {
  // Puts an imp to sleep that nobody uses. Never waits for the imp's turn: the queue for memory
  // calls this while a boot that holds the turn may wait in it. Returns null once the imp sleeps.
  readonly trySleep: (attempt: SleepAttempt) => Promise<Refused | null>;

  // puts a held imp to sleep because impd stops, whoever uses it
  readonly sleepForShutdown: (imp: HeldRecord) => Promise<Refused | null>;

  readonly isWaitingForYoungGuest: (id: string) => boolean;

  // the error of the last sleep that the disk had no room for
  readonly readDiskFullError: () => Error | null;
}

export function createSleepAttempts(deps: Readonly<SleepAttemptsDeps>): SleepAttempts {
  const youngGuests = new Set<string>();

  const lastDiskFull: { error: Error | null } = { error: null };

  const isUnused = (imp: ImpRecord, lastUseMs: number | null): boolean => {
    if (imp.state !== 'running' || imp.claim !== undefined || deps.countUses(imp.id) > 0) {
      return false;
    }

    if (imp.holdUntil !== null && imp.holdUntil.getTime() > deps.now()) {
      return false;
    }

    return (
      lastUseMs === null ||
      Math.max(imp.lastActiveAt.getTime(), imp.lastRequestAt?.getTime() ?? 0) <= lastUseMs
    );
  };

  const probeUnused = async (attempt: SleepAttempt): Promise<boolean> => {
    const fresh = await readImpById(deps.db, attempt.id);

    return fresh !== undefined && isUnused(fresh, attempt.lastUseMs);
  };

  const buildYoungGuestWait = (attempt: SleepAttempt): YoungGuestWait => {
    if (attempt.lastUseMs === null) {
      return { wait: false };
    }

    return {
      wait: true,
      probeWanted: () => {
        youngGuests.add(attempt.id);

        return probeUnused(attempt);
      },
    };
  };

  const sleepHeld = async (
    imp: HeldRecord,
    how: 'ifUnused' | 'shutdown',
    reason: string,
    youngGuest?: YoungGuestWait,
  ): Promise<Refused | null> => {
    try {
      const after = await deps.sleepImp(imp, how, reason, youngGuest);

      if (isRefused(after)) {
        return after;
      }

      return after.state === 'sleeping' ? null : buildBusyRefusal();
    } catch (error) {
      if (isDiskFullError(error)) {
        lastDiskFull.error = error;

        return buildRefused(
          'DISK_FULL',
          'The disk has no room to save its memory. Free disk space.',
        );
      }

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('could not sleep: {error}', { error: getErrorMessage(error) });

      return buildRefused(
        'SLEEP_FAILED',
        'The last try to put it to sleep failed. See impd’s log.',
      );
    } finally {
      youngGuests.delete(imp.id);
    }
  };

  return {
    trySleep: async (attempt) => {
      const tried = await deps.tryWithImp(attempt.id, (imp) =>
        imp !== undefined && isUnused(imp, attempt.lastUseMs)
          ? sleepHeld(imp, 'ifUnused', attempt.why, buildYoungGuestWait(attempt))
          : Promise.resolve(buildBusyRefusal()),
      );

      return tried.ran ? tried.value : buildBusyRefusal();
    },
    sleepForShutdown: (imp) => sleepHeld(imp, 'shutdown', 'impd is stopping'),
    isWaitingForYoungGuest: (id) => youngGuests.has(id),
    readDiskFullError: () => lastDiskFull.error,
  };
}

function buildBusyRefusal(): Refused {
  return buildRefused('BUSY', 'It was in use when it was due to sleep.');
}
