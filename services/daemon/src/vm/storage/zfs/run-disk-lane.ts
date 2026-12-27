import type { KeyedMutex } from '../../../platform/process/keyed-mutex';
import { diskDeadline } from '../disk-deadline';

export function runDiskLane<T>(
  mutex: KeyedMutex,
  lane: 'zfs' | 'snapshot',
  task: () => Promise<T>,
): Promise<T> {
  const signal = diskDeadline.getStore();

  if (signal === undefined) {
    return mutex.runExclusive(lane, task);
  }

  signal.throwIfAborted();

  const expired = Promise.withResolvers<never>();

  const stop = () => {
    expired.reject(signal.reason);
  };

  signal.addEventListener('abort', stop, { once: true });

  // The caller may leave the queue on expiry. Once the task starts, the caller
  // waits for the command and its cleanup to finish before retrying.
  const queued = mutex.runExclusive(lane, () => {
    signal.removeEventListener('abort', stop);
    signal.throwIfAborted();

    return task();
  });

  return Promise.race([queued, expired.promise]);
}
