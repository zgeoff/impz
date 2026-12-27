import type { CommandRunner } from '../../platform/process/command-runner';
import { DISK_TIMEOUT_MS } from './constants';
import { diskDeadline } from './disk-deadline';

export function createDiskCommand(run: CommandRunner): CommandRunner {
  return async (argv, options) => {
    const limit = diskDeadline.getStore() ?? AbortSignal.timeout(DISK_TIMEOUT_MS);
    const signal = options?.signal === undefined ? limit : AbortSignal.any([limit, options.signal]);

    signal.throwIfAborted();

    const result = await run(argv, { ...options, signal });

    // A successful snapshot still needs releasing if its deadline just expired.
    // The next command checks the signal before it starts.
    if (result.exitCode !== 0) {
      signal.throwIfAborted();
    }

    return result;
  };
}
