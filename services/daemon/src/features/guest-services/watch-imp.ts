import type { ImpID } from '../../core/tables/types';
import type { GuestDeps } from './types';

export interface ImpWatch {
  // forgets the changes so far, before a look at the imp
  readonly reset: () => void;

  // ends at the next change since the reset, one that came before this call included, or in time
  readonly waitForChange: (timeoutMs: number) => Promise<void>;

  // ends in time, whatever changes
  readonly pause: (timeoutMs: number) => Promise<void>;
  readonly end: () => void;
}

// Each wait ends when the signal aborts too.
export function watchImp(
  deps: Pick<GuestDeps, 'followImps' | 'clock'>,
  id: ImpID,
  signal: AbortSignal,
): ImpWatch {
  const changed = { isSeen: false, report: () => {} };

  const end = deps.followImps('all', (change) => {
    if ((change.after ?? change.before)?.id === id) {
      changed.isSeen = true;

      changed.report();
    }
  });

  const pause = (timeoutMs: number, onStart?: (stop: () => void) => void): Promise<void> => {
    if (signal.aborted) {
      return Promise.resolve();
    }

    const waiting = Promise.withResolvers<void>();

    const stop = () => {
      cancelTimer();

      signal.removeEventListener('abort', stop);
      waiting.resolve();
    };

    const cancelTimer = deps.clock.schedule(stop, timeoutMs);

    signal.addEventListener('abort', stop, { once: true });
    onStart?.(stop);

    return waiting.promise;
  };

  return {
    reset: () => {
      changed.isSeen = false;
    },
    waitForChange: async (timeoutMs) => {
      if (changed.isSeen) {
        return;
      }

      await pause(timeoutMs, (stop) => {
        changed.report = stop;
      });

      changed.report = () => {};
    },
    pause: (timeoutMs) => pause(timeoutMs),
    end,
  };
}
