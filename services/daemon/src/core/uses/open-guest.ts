import { isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';

interface Guest {
  readonly vmId: string | null;
}

interface Use {
  readonly bind: (vmId: string | null) => void;
  readonly end: () => void;
}

interface OpenOptions<T extends Guest> {
  readonly mode: 'wake' | 'wait' | 'now';
  readonly signal?: AbortSignal;
  readonly reserve: () => Use | undefined;
  readonly observe: () => { readonly isFree: () => boolean; readonly end: () => void };
  readonly read: () => Promise<{ readonly imp: T; readonly isRunning: boolean } | Refused>;
  readonly admit?: (guest: T) => Refused | null;
  readonly takeTurn: (
    action: (imp: T) => void,
  ) => Promise<{ readonly imp: T; readonly wokeMs: number | null } | Refused>;
  readonly stamp: () => void;
}

export async function openGuest<T extends Guest>(options: OpenOptions<T>) {
  const signal = options.signal;

  signal?.throwIfAborted();
  const observation = options.observe();
  const use = options.reserve();
  let ended = false;

  const end = () => {
    if (ended) {
      return;
    }

    ended = true;
    signal?.removeEventListener('abort', end);
    use?.end();
  };

  const refuse = (refused: Refused) => {
    end();

    return refused;
  };

  const bind = (imp: T) => {
    signal?.throwIfAborted();

    if (use !== undefined) {
      use.bind(imp.vmId);
      options.stamp();
    }
  };

  signal?.addEventListener('abort', end, { once: true });

  try {
    const read = await options.read();

    if (isRefused(read)) {
      return refuse(read);
    }

    const found = read.imp;

    signal?.throwIfAborted();

    // Bind in the same synchronous step as the last validity check. The timestamp
    // belongs to this accepted use, never to a failed attempt on an older row.
    const isFree = observation.isFree();
    const isOpen = read.isRunning && isFree;

    if (isOpen || options.mode === 'now') {
      const refused = options.admit?.(found) ?? null;

      if (refused !== null) {
        return refuse(refused);
      }
    }

    if (isOpen) {
      bind(found);

      return { imp: found, wokeMs: null, available: true as const, end };
    }

    if (options.mode === 'now') {
      end();

      return {
        imp: found,
        wokeMs: null,
        available: false as const,
        isGone: isFree && found.vmId !== null,
        end,
      };
    }

    const running = await options.takeTurn(bind);

    if (isRefused(running)) {
      return refuse(running);
    }

    signal?.throwIfAborted();

    return { ...running, available: true as const, end };
  } catch (error) {
    end();
    throw error;
  } finally {
    observation.end();
  }
}
