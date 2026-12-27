import { diskDeadline } from './disk-deadline';

export async function runDiskCall<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();

  const expired = Promise.withResolvers<never>();

  const stop = () => {
    expired.reject(signal.reason);
  };

  signal.addEventListener('abort', stop, { once: true });

  try {
    return await Promise.race([diskDeadline.run(signal, run), expired.promise]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}
