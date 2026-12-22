import { getErrorMessage } from '@impz/shared';
import { createBackgroundWork } from '@zgeoff/std';
import type { BackgroundWork } from '@zgeoff/std';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { waitWithin } from '../platform/process/wait-within';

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

export async function stopBackground(
  work: Pick<BackgroundWork, 'stop'>,
  timeoutMs: number,
): Promise<void> {
  const outcome = await work.stop(timeoutMs);

  if (outcome.unfinished.length > 0) {
    getImpdLogger('stop').warning('going on with work unfinished: {unfinished}', {
      unfinished: outcome.unfinished.join(', '),
    });
  }
}

interface StoppableOperations {
  readonly stop: () => Promise<void>;
}

interface StopOperationsLimits {
  readonly operationsMs: number;
  readonly backgroundMs: number;
}

// The two waits share one step of the stop, which gets 10 s, so together they end within it and the
// names of unfinished work reach the log.
const STOP_OPERATIONS_LIMITS: StopOperationsLimits = { operationsMs: 4000, backgroundMs: 5000 };

// An operation can take the whole step to stop, or never stop, so the background work stops after
// `operationsMs` at the latest. The step still waits for the operations after that.
export async function stopOperations(
  operations: StoppableOperations,
  background: Pick<BackgroundWork, 'stop'>,
  limits: StopOperationsLimits = STOP_OPERATIONS_LIMITS,
): Promise<void> {
  const stopping = operations.stop();

  await waitWithin(stopping, limits.operationsMs);
  await stopBackground(background, limits.backgroundMs);
  await stopping;
}
