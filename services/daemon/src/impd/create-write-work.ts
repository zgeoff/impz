import { getErrorMessage } from '@impz/shared';
import { createBackgroundWork } from '@zgeoff/std';
import type { BackgroundWork } from '@zgeoff/std';
import { getImpdLogger } from '../platform/process/get-impd-logger';

// Owns the work that follows a database write, which stops first, so a later write starts none.
export function createWriteWork(): BackgroundWork {
  return createBackgroundWork({
    onError: (error) => {
      getImpdLogger('events').warning('could not follow a database write: {error}', {
        error: getErrorMessage(error),
      });
    },
  });
}

// Owns the rest of the work that nothing awaits. The other parts start work while they stop, so
// this stops after them.
export function createImpdBackground(): BackgroundWork {
  return createBackgroundWork({
    onError: (error, label) => {
      getImpdLogger('background').warning('{label} failed: {error}', {
        label,
        error: getErrorMessage(error),
      });
    },
  });
}

// under the 10 s that a step of the stop gets, so the names of unfinished work reach the log
const STOP_BACKGROUND_MAX_MS = 9000;

export async function stopBackground(work: Pick<BackgroundWork, 'stop'>): Promise<void> {
  const outcome = await work.stop(STOP_BACKGROUND_MAX_MS);

  if (outcome.unfinished.length > 0) {
    getImpdLogger('stop').warning('going on with work unfinished: {unfinished}', {
      unfinished: outcome.unfinished.join(', '),
    });
  }
}
