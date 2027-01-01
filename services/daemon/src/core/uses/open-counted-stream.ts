import { isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';

interface Closable {
  readonly close: () => void;
}

// Opens a stream to a guest that is open, and lets the guest's use go when the stream closes or
// never opens.
export async function openCountedStream<T extends Closable>(
  guest: Readonly<{ end: () => void }>,
  open: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T>;

export async function openCountedStream<T extends Closable>(
  guest: Readonly<{ end: () => void }>,
  open: () => Promise<T | Refused>,
  signal?: AbortSignal,
): Promise<T | Refused>;

export async function openCountedStream<T extends Closable>(
  guest: Readonly<{ end: () => void }>,
  open: () => Promise<T | Refused>,
  signal?: AbortSignal,
): Promise<T | Refused> {
  try {
    signal?.throwIfAborted();

    const stream = await open();

    if (isRefused(stream)) {
      guest.end();

      return stream;
    }

    if (signal?.aborted === true) {
      stream.close();
      signal.throwIfAborted();
    }

    return {
      ...stream,
      close: () => {
        guest.end();
        stream.close();
      },
    };
  } catch (error) {
    guest.end();
    throw error;
  }
}
