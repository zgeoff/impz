interface Queue {
  readonly waiting: Set<() => void>;
  readonly empty: PromiseWithResolvers<void>;
}

export function createTurnQueue() {
  const queues = new Map<string, Queue>();

  // Keep an observation only while a guest opener reads the row and checks its caller.
  // A completed turn matters as much as a turn still in progress.
  const observations = new Map<string, Set<symbol>>();

  const observe = (id: string) => {
    const token = Symbol('guest read');
    const active = observations.get(id) ?? new Set<symbol>();

    if (!queues.has(id)) {
      active.add(token);
      observations.set(id, active);
    }

    return {
      isFree: () => observations.get(id)?.has(token) === true && !queues.has(id),
      end: () => {
        active.delete(token);

        if (active.size === 0 && observations.get(id) === active) {
          observations.delete(id);
        }
      },
    };
  };

  const invalidate = (id: string) => {
    observations.delete(id);
  };

  const runExclusive = async <T>(
    key: string,
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    signal?.throwIfAborted();
    invalidate(key);

    const current = queues.get(key);

    const queue = current ?? {
      waiting: new Set<() => void>(),
      empty: Promise.withResolvers<void>(),
    };

    if (current === undefined) {
      queues.set(key, queue);

      await Promise.resolve();
    } else {
      await waitInQueue(queue, signal);
    }

    try {
      return await task();
    } finally {
      const next = queue.waiting.values().next();

      if (next.done === true) {
        queues.delete(key);
        queue.empty.resolve();
      } else {
        queue.waiting.delete(next.value);
        next.value();
      }
    }
  };

  return {
    observe,
    invalidate,
    runExclusive,

    tryRunExclusive: async <T>(key: string, task: () => Promise<T>) => {
      if (queues.has(key)) {
        return { ran: false } as const;
      }

      const value = await runExclusive(key, task);

      return { ran: true, value } as const;
    },
    isLocked: (key: string) => queues.has(key),
    countQueued: (key: string) => {
      const queue = queues.get(key);

      return queue === undefined ? 0 : 1 + queue.waiting.size;
    },
    waitForAll: async () => {
      while (queues.size > 0) {
        await Promise.all([...queues.values()].map((queue) => queue.empty.promise));
      }
    },
  };
}

function waitInQueue(queue: Queue, signal: AbortSignal | undefined): Promise<void> {
  const ready = Promise.withResolvers<void>();

  const admit = () => {
    signal?.removeEventListener('abort', cancel);
    ready.resolve();
  };

  const cancel = () => {
    queue.waiting.delete(admit);
    ready.reject(signal?.reason);
  };

  queue.waiting.add(admit);
  signal?.addEventListener('abort', cancel, { once: true });

  return ready.promise;
}
