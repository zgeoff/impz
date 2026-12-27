interface Queue {
  readonly waiting: Set<() => void>;
  readonly empty: PromiseWithResolvers<void>;
}

export function createTurnQueue() {
  const queues = new Map<string, Queue>();

  const runExclusive = async <T>(
    key: string,
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    signal?.throwIfAborted();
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
