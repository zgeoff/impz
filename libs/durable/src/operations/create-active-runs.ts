// The runs an operation runner has under way, each with the controller that aborts it. Once
// stopped, it starts no run and refuses each call made through it, so a run that ends after the
// stop writes nothing and ends quietly.
export interface ActiveRuns {
  readonly run: (id: string, runToEnd: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  readonly findRun: (id: string) => Promise<void> | undefined;
  readonly abort: (id: string) => void;
  readonly withRunning: <T>(work: () => Promise<T>) => Promise<T>;
  readonly isStopped: () => boolean;
  readonly stop: () => Promise<void>;
}

interface ActiveRun {
  readonly promise: Promise<void>;
  readonly controller: AbortController;
}

export function createActiveRuns(): ActiveRuns {
  const active = new Map<string, ActiveRun>();

  const lifecycle = { isStopped: false };

  const runAndRelease = async (
    id: string,
    runToEnd: (signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void> => {
    try {
      await runToEnd(signal);
    } catch (error) {
      if (!lifecycle.isStopped) {
        throw error;
      }
    } finally {
      active.delete(id);
    }
  };

  return {
    // a stopped runner resolves a run with its operation left open, for the next start to resume
    run: (id, runToEnd) => {
      const current = active.get(id);

      if (current !== undefined) {
        return current.promise;
      }

      if (lifecycle.isStopped) {
        return Promise.resolve();
      }

      const controller = new AbortController();

      const promise = runAndRelease(id, runToEnd, controller.signal);

      active.set(id, { promise, controller });

      return promise;
    },
    findRun: (id) => active.get(id)?.promise,
    abort: (id) => {
      active.get(id)?.controller.abort();
    },
    withRunning: (work) => {
      if (lifecycle.isStopped) {
        return Promise.reject(new RunnerStoppedError());
      }

      return work();
    },
    isStopped: () => lifecycle.isStopped,
    stop: async () => {
      lifecycle.isStopped = true;

      const runs = [...active.values()];

      for (const current of runs) {
        current.controller.abort();
      }

      await Promise.allSettled(runs.map((current) => current.promise));
    },
  };
}

class RunnerStoppedError extends Error {
  constructor() {
    super('the operation runner stopped');

    this.name = 'RunnerStoppedError';
  }
}
