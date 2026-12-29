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
  readonly read: () => Promise<{ readonly imp: T; readonly isRunning: boolean }>;
  readonly admit?: (guest: T) => void;
  readonly check?: ((guest: T) => void) | undefined;
  readonly takeTurn: (
    action: (imp: T) => void,
  ) => Promise<{ readonly imp: T; readonly wokeMs: number | null }>;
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

  const bind = (imp: T) => {
    signal?.throwIfAborted();
    options.check?.(imp);

    if (use !== undefined) {
      use.bind(imp.vmId);
      options.stamp();
    }
  };

  signal?.addEventListener('abort', end, { once: true });

  try {
    const read = await options.read();

    const found = read.imp;

    signal?.throwIfAborted();

    // Bind in the same synchronous step as the last validity check. The timestamp
    // belongs to this accepted use, never to a failed attempt on an older row.
    const isFree = observation.isFree();

    if (read.isRunning && isFree) {
      options.admit?.(found);
      bind(found);

      return { imp: found, wokeMs: null, available: true as const, end };
    }

    if (options.mode === 'now') {
      options.admit?.(found);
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

    signal?.throwIfAborted();

    return { ...running, available: true as const, end };
  } catch (error) {
    end();
    throw error;
  } finally {
    observation.end();
  }
}
