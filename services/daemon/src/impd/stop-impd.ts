import { getErrorMessage } from '@impz/shared';
import type { BackgroundWork } from '@zgeoff/std';
import type { Imps } from '../imps/imps/imp-service';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { StartTimer } from '../platform/process/start-timer';
import type { Ticker } from '../platform/process/ticker';
import { waitWithin } from '../platform/process/wait-within';

// within the 120 s that scripts/dev/dev.sh gives `docker stop`
const STOP_DEADLINE_MS = 100_000;
const STOP_LOOPS_MS = 10_000;
const STOP_CLOSE_MS = 50_000;
const STOP_FINAL_MS = 5000;
const STOP_BACKGROUND_MS = 2500;

// a token exchange under way takes up to 30 s, and its rotated refresh token must be
// stored before the database closes
const STOP_PART_MAX_MS = 40_000;

interface Stoppable {
  readonly stop: () => Promise<void>;
}

export interface ImpdStopParts {
  closers?: readonly { readonly name: string; readonly close: () => Promise<void> }[];
  stopSessionLogs?: (() => Promise<void>) | undefined;
  stopMetrics?: () => void;
  dbWrites?: Pick<BackgroundWork, 'stop'>;
  diskUsage?: { readonly stop: () => void };
  tickers?: readonly Ticker[];
  reconcilers?: Stoppable;
  https?: (Stoppable & { readonly stopLoops?: () => Promise<void> }) | null;
  tailnetNames?: Stoppable | null;
  secrets?: { readonly stopRefreshes: () => Promise<void> };
  broker?: Stoppable;
  egress?: { readonly stop: () => void };
  closeExecSessions?: () => void;
  publicMcp?: Stoppable | null;
  api?: { readonly stop: (closeActiveConnections: boolean) => Promise<void> };
  imps?: Pick<
    Imps,
    'stopAdmission' | 'sleepAllImps' | 'waitForLifecycle' | 'bootTemplates' | 'memoryWarm'
  > & { readonly guestNetwork: Pick<Imps['guestNetwork'], 'waitForReleases'> };
  operations?: Stoppable;
  background?: Pick<BackgroundWork, 'stop'>;
  storage?: Stoppable;
  stopTelemetry?: (() => Promise<void>) | null;
  oauth?: { readonly close: () => Promise<void> };
  db?: { readonly destroy: () => Promise<void> } | null;
}

export interface ImpdStopOptions {
  readonly sleepImps: boolean;
  readonly deadlineMs?: number;
  readonly timer?: { readonly schedule: StartTimer; readonly now: () => number };
  readonly stepMaxMs?: number;
}

type ImpdStopOutcome = 'stopped' | 'timed-out' | 'failed';

export interface ImpdStopStep {
  readonly step: string;
  readonly outcome: ImpdStopOutcome;
}

export interface Stopped {
  readonly steps: readonly ImpdStopStep[];
  readonly isDone: boolean;
}

export async function stopImpd(
  parts: Readonly<ImpdStopParts>,
  options: Readonly<ImpdStopOptions>,
): Promise<Stopped> {
  const deadlineMs = options.deadlineMs ?? STOP_DEADLINE_MS;
  const now = options.timer?.now ?? (() => performance.now());
  const started = now();
  const deadline = started + deadlineMs;
  const readLeftMs = () => Math.max(0, deadline - now());

  const readStepMs = () =>
    Math.min(STOP_FINAL_MS, options.stepMaxMs ?? STOP_FINAL_MS, readLeftMs());

  const steps: ImpdStopStep[] = [];

  const runStep = async (
    step: string,
    durationMs: number,
    task: () => Promise<unknown> | void,
  ): Promise<boolean> => {
    const index = steps.length;

    steps.push({ step, outcome: 'timed-out' });

    try {
      const finished = await waitWithin(
        Promise.resolve(task()),
        durationMs,
        options.timer?.schedule,
      );

      if (!finished) {
        getImpdLogger('stop').info('{step} still running after {durationMs}ms; going on', {
          step,
          durationMs: String(durationMs),
        });
      }

      steps[index] = { step, outcome: finished ? 'stopped' : 'timed-out' };

      return finished;
    } catch (error) {
      steps[index] = buildFailedStep(step, error);

      return false;
    }
  };

  // The work times its own wait, so nothing limits this step. A limit beside it could end the stop
  // first, and the names of the unfinished work would reach the log after impd had stopped.
  const stopWork = async (
    step: string,
    durationMs: number,
    work: Pick<BackgroundWork, 'stop'>,
  ): Promise<void> => {
    const index = steps.length;

    steps.push({ step, outcome: 'timed-out' });

    try {
      const outcome = await work.stop(durationMs);

      const unfinished = outcome.unfinished;

      if (unfinished.length > 0) {
        getImpdLogger('stop').warning('going on with work unfinished: {unfinished}', {
          unfinished: unfinished.join(', '),
        });
      }

      steps[index] = { step, outcome: unfinished.length === 0 ? 'stopped' : 'timed-out' };
    } catch (error) {
      steps[index] = buildFailedStep(step, error);
    }
  };

  const readBudget = (until: number, maximum: number): number =>
    Math.min(maximum, options.stepMaxMs ?? maximum, Math.max(0, until - now()));

  const drains: Promise<unknown>[] = [];
  const drainDeadline = Math.min(deadline, now() + STOP_LOOPS_MS);

  const drain = (name: string, action: () => void | Promise<unknown>): void => {
    drains.push(runStep(name, readBudget(drainDeadline, STOP_LOOPS_MS), action));
  };

  const dbWrites = parts.dbWrites;
  const diskUsage = parts.diskUsage;
  const tickers = parts.tickers;
  const reconcilers = parts.reconcilers;

  if (dbWrites) {
    drains.push(stopWork('db-writes', readBudget(drainDeadline, STOP_LOOPS_MS), dbWrites));
  }

  if (diskUsage) {
    drain('disk-usage', () => {
      diskUsage.stop();
    });
  }

  if (tickers) {
    drain('tickers', () => Promise.all(tickers.map((ticker) => ticker.stop())));
  }

  if (reconcilers) {
    drain('reconcilers', () => reconcilers.stop());
  }

  const https = parts.https;

  if (https?.stopLoops) {
    drain('https-loops', https.stopLoops);
  }

  const rotations = parts.secrets?.stopRefreshes;

  const refreshed =
    rotations === undefined
      ? undefined
      : runStep('broker-refresh', Math.min(STOP_PART_MAX_MS, readLeftMs()), rotations);

  await Promise.all(drains);

  const slots = parts.imps?.guestNetwork;

  // A removed imp's slot is free once the broker and the resolver let it go, and both close below.
  // The next start asks again for a slot that is not free by then.
  if (slots !== undefined) {
    await runStep('slots', Math.min(STOP_BACKGROUND_MS, readStepMs()), slots.waitForReleases);
  }

  const closeDeadline = Math.min(deadline, now() + STOP_CLOSE_MS);

  const close = (name: string, task: () => Promise<void> | void) =>
    runStep(name, readBudget(closeDeadline, STOP_PART_MAX_MS), task);

  for (const part of parts.closers?.toReversed() ?? []) {
    await close(part.name, part.close);
  }

  const broker = parts.broker;
  const tailnetNames = parts.tailnetNames;
  const publicMcp = parts.publicMcp;
  const api = parts.api;
  const closeExecSessions = parts.closeExecSessions;
  const egress = parts.egress;

  if (broker) {
    await close('broker', () => broker.stop());
  }

  if (https) {
    await close('https', () => https.stop());
  }

  if (tailnetNames) {
    await close('tailnet-names', () => tailnetNames.stop());
  }

  if (publicMcp) {
    await close('public-mcp', () => publicMcp.stop());
  }

  if (api) {
    await close('api', () => api.stop(true));
  }

  if (closeExecSessions) {
    await close('exec-sessions', closeExecSessions);
  }

  if (egress) {
    await close('egress', () => {
      egress.stop();
    });
  }

  // a wake or boot cut short leaves a Firecracker that no record knows
  const imps = parts.imps;
  const state = { settled: true };

  if (imps !== undefined) {
    imps.stopAdmission();

    state.settled = options.sleepImps
      ? await runStep('sleep', readLeftMs(), async () => {
          await imps.waitForLifecycle();
          await imps.sleepAllImps();
        })
      : await runStep('lifecycle', readLeftMs(), () => imps.waitForLifecycle());

    await runStep('templates', readStepMs(), () => imps.bootTemplates?.stop());

    // a warm left running outlives impd and reads a file the next start may replace
    await runStep('memory-warms', readStepMs(), () => imps.memoryWarm?.stopAll());

    if (parts.stopSessionLogs !== undefined) {
      await runStep('session-logs', readStepMs(), parts.stopSessionLogs);
    }

    if (state.settled && options.sleepImps) {
      const sleptMs = Math.round(now() - started);

      getImpdLogger('stop').info('every imp asleep in {sleptMs}ms', { sleptMs: String(sleptMs) });
    }
  }

  // After the sleep pass, whose sleeps are operations. A step still running leaves its operation
  // open for the next start to resume, and the stopped runner writes nothing once the database
  // closes. A sleep still running needs the runner to write its record, so the runner keeps going.
  const operations = parts.operations;

  if (state.settled && operations !== undefined) {
    await runStep('operations', readStepMs(), () => operations.stop());
  }

  const background = parts.background;

  // after the operations, which start some of this work while they stop
  if (state.settled && background !== undefined) {
    await stopWork('background', Math.min(STOP_BACKGROUND_MS, readStepMs()), background);
  }

  // a reclaim pass left running would race the next impd's start
  const storage = parts.storage;

  if (storage !== undefined) {
    await runStep('storage', readStepMs(), () => storage.stop());
  }

  const isDone = (await refreshed) !== false && state.settled;

  if (isDone) {
    const end = Math.min(deadline, now() + STOP_FINAL_MS);

    const finish = (name: string, action: () => Promise<void> | void) =>
      runStep(name, readBudget(end, STOP_FINAL_MS), action);

    const stopMetrics = parts.stopMetrics;
    const oauth = parts.oauth;
    const db = parts.db;
    const stopTelemetry = parts.stopTelemetry;

    if (stopMetrics) {
      await finish('metrics', stopMetrics);
    }

    if (oauth) {
      await finish('oauth', () => oauth.close());
    }

    if (db) {
      await finish('database', () => db.destroy());
    }

    if (stopTelemetry) {
      await finish('telemetry', stopTelemetry);
    }
  }

  return { steps, isDone };
}

function buildFailedStep(step: string, error: unknown): ImpdStopStep {
  getImpdLogger('stop').warning('{step} failed: {error}', { step, error: getErrorMessage(error) });

  return { step, outcome: 'failed' };
}
