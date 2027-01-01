import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { startTicker } from '../platform/process/ticker';
import type { Ticker, TickerTimer } from '../platform/process/ticker';
import { IMPD_STARTUP_STEPS } from './impd-startup-steps';
import type { ImpdStartupStep } from './impd-startup-steps';
import { stopImpd } from './stop-impd';
import type { ImpdStopOptions, ImpdStopParts, Stopped } from './stop-impd';
import type { ImpdShutdown, Part } from './types';

interface LifecycleOptions {
  readonly clock: Pick<Clock, 'schedule'>;
  readonly shutdown?: ImpdShutdown;
  readonly onStartupStep?: (step: ImpdStartupStep) => void;
  readonly tickerTimer?: TickerTimer;
}

export function createImpdLifecycle(options: LifecycleOptions) {
  const request = options.shutdown;
  const startup: ImpdStartupStep[] = [];

  const controller = new AbortController();

  const closers: { name: string; close: () => Promise<void> }[] = [];
  const tickers: Ticker[] = [];
  const plan: ImpdStopParts = { closers };

  const onStartTicker = (ticker: Ticker): void => {
    tickers.push(ticker);

    plan.tickers = tickers;
  };

  let started = false;
  let stopping: Promise<Stopped> | undefined;

  const begin = (step: ImpdStartupStep): void => {
    request?.signal.throwIfAborted();
    invariant(IMPD_STARTUP_STEPS[startup.length] === step, `Unexpected startup step: ${step}`);

    startup.push(step);
    options.onStartupStep?.(step);
  };

  const runPhase = async (
    step: 'beforeImps' | 'afterImps' | 'open',
    parts: readonly Part[],
  ): Promise<void> => {
    for (const part of parts) {
      const task = part[step];

      if (task === undefined) {
        continue;
      }

      const report = (): void => {
        getImpdLogger('imps').info('waiting for {part} in {step}', { part: part.name, step });

        cancel = options.clock.schedule(report, 10_000);
      };

      let cancel = options.clock.schedule(report, 10_000);

      try {
        const close = await task();

        if (close !== undefined) {
          closers.push({ name: part.name, close });
        }
      } finally {
        cancel();
      }
    }
  };

  const startLoops = (parts: readonly Part[]): void => {
    for (const part of parts) {
      for (const loop of part.loops ?? []) {
        const ticker = startTicker({
          label: `${part.name}.${loop.name}`,
          intervalMs: loop.everyMs,
          task: loop.run,
          timer: options.tickerTimer,
        });

        onStartTicker(ticker);
      }
    }
  };

  const finish = (stopOptions: ImpdStopOptions): Promise<Stopped> => {
    controller.abort();

    return stopImpd(plan, stopOptions);
  };

  const stop = (stopOptions: ImpdStopOptions): Promise<Stopped> => {
    if (stopping === undefined) {
      const result = Promise.withResolvers<Stopped>();

      stopping = result.promise;

      result.resolve(finish(stopOptions));
    }

    return stopping;
  };

  const start = async <Running>(assemble: () => Promise<Running>): Promise<Running> => {
    try {
      const result = await assemble();

      request?.signal.throwIfAborted();
      invariant(startup.length === IMPD_STARTUP_STEPS.length);

      started = true;

      return result;
    } catch (error) {
      const interrupted = request?.signal.aborted === true && error === request.signal.reason;
      const sleepImps = interrupted && request.sleepImps && startup.includes('long-work');

      const result = await stop({ sleepImps });

      if (interrupted && !result.isDone) {
        throw new Error('impd stopped with unfinished work', { cause: error });
      }

      throw error;
    }
  };

  const isStarted = () => started && !controller.signal.aborted;

  return {
    plan,
    startup,
    begin,
    runPhase,
    startLoops,
    onStartTicker,
    start,
    stop,
    stopSteps: async (stopOptions: ImpdStopOptions) => {
      const result = await stop(stopOptions);

      return result.steps;
    },
    stopping: controller.signal,
    isStarted,
    isReady: (imageReady: boolean) => isStarted() && imageReady,
  };
}
