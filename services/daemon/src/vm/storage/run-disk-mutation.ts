import { diskDeadline } from './disk-deadline';

// The caller can retry as soon as this rejects. Keep its turn until the aborted
// command exits and the backend has removed any partial clone.
export async function runDiskMutation<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();

  try {
    return await diskDeadline.run(signal, run);
  } finally {
    signal.throwIfAborted();
  }
}
