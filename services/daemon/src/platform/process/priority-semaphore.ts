export type TaskPriority = 'foreground' | 'background';

export interface PrioritySemaphore {
  readonly run: <T>(
    priority: TaskPriority,
    task: () => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;
}

// A free slot goes to the oldest waiting foreground task, and to a background
// task only when no foreground task waits.
export function createPrioritySemaphore(limit: number): PrioritySemaphore {
  const waiters: Record<TaskPriority, (() => void)[]> = { foreground: [], background: [] };
  let active = 0;

  return {
    run: async <T>(
      priority: TaskPriority,
      task: () => Promise<T>,
      signal?: AbortSignal,
    ): Promise<T> => {
      signal?.throwIfAborted();

      if (active >= limit) {
        const turn = Promise.withResolvers<void>();
        const waiting = waiters[priority];

        const start = () => {
          signal?.removeEventListener('abort', cancel);
          turn.resolve();
        };

        const cancel = () => {
          const index = waiting.indexOf(start);

          if (index !== -1) {
            waiting.splice(index, 1);
            turn.reject(signal?.reason);
          }
        };

        waiting.push(start);
        signal?.addEventListener('abort', cancel, { once: true });

        await turn.promise;
      } else {
        active += 1;
      }

      try {
        signal?.throwIfAborted();

        return await task();
      } finally {
        const next = waiters.foreground.shift() ?? waiters.background.shift();

        if (next === undefined) {
          active -= 1;
        } else {
          next();
        }
      }
    },
  };
}
