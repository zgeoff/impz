import type { ImpdShutdown } from './types';

interface Signals {
  readonly on: (name: NodeJS.Signals, handler: () => void) => unknown;
  readonly off: (name: NodeJS.Signals, handler: () => void) => unknown;
}

interface StopOptions {
  readonly sleepImps: boolean;
}

interface RunningImpd {
  readonly shutdown: (options: StopOptions) => Promise<{ isDone: boolean }>;
}

export async function runImpd(
  signals: Signals,
  start: (shutdown: ImpdShutdown) => Promise<RunningImpd>,
): Promise<number> {
  const request = new AbortController();

  const stopping = Promise.withResolvers<void>();
  const shutdown = { signal: request.signal, sleepImps: false };

  const requestStop = (sleepImps: boolean): void => {
    if (request.signal.aborted) {
      return;
    }

    shutdown.sleepImps = sleepImps;

    request.abort();
    stopping.resolve();
  };

  const onTerminate = (): void => {
    requestStop(true);
  };

  const onRestart = (): void => {
    requestStop(false);
  };

  signals.on('SIGTERM', onTerminate);
  signals.on('SIGINT', onTerminate);
  signals.on('SIGHUP', onRestart);

  try {
    const daemon = await start(shutdown);

    await stopping.promise;

    const result = await daemon.shutdown({ sleepImps: shutdown.sleepImps });

    return result.isDone ? 0 : 1;
  } catch (error) {
    if (request.signal.aborted && error === request.signal.reason) {
      return 0;
    }

    throw error;
  } finally {
    signals.off('SIGTERM', onTerminate);
    signals.off('SIGINT', onTerminate);
    signals.off('SIGHUP', onRestart);
  }
}
