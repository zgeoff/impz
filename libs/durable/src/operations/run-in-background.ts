import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import type { DurableLog } from '../types';

export function runInBackground(
  id: string,
  run: (id: string) => Promise<void>,
  log: DurableLog,
): void {
  const runQuietly = async (): Promise<void> => {
    try {
      await run(id);
    } catch (error) {
      log.warning('operation {operationId} stopped: {error}', {
        operationId: id,
        error: getErrorMessage(error),
      });
    }
  };

  ignoreRejection(runQuietly(), 'runQuietly logs the failure');
}
