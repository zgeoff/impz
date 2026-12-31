import { ignoreRejection } from '@zgeoff/std';

type LogError = (id: string, error: unknown) => void;

// The log work that nobody waits for until impd stops.
export function createLogWork(logError: LogError) {
  const running = new Set<Promise<void>>();

  let isClosed = false;

  const runLogWork = async (id: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      logError(id, error);
    }
  };

  const track = async (task: Promise<void>) => {
    running.add(task);

    await task;

    running.delete(task);
  };

  return {
    start: (id: string, work: () => Promise<void>): void => {
      if (!isClosed) {
        ignoreRejection(track(runLogWork(id, work)), 'session log work reports its failure');
      }
    },

    // starts nothing more, and resolves once the work under way has ended
    close: async (): Promise<void> => {
      isClosed = true;

      await Promise.all(running);
    },
  };
}
