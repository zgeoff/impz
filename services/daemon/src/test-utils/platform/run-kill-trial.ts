import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpd, TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import type { LoggedDatabase } from '../../core/events/open-imp-database';
import { buildKillPoints } from './build-kill-points';
import { runWithStack } from './run-with-stack';

export type TrialImpd = Omit<TestImpd, 'db'> & { readonly db: LoggedDatabase };

export type WrapCall = ReturnType<typeof buildKillPoints>['wrapCall'];

interface KillTrial<T> {
  readonly stopAt: Parameters<typeof buildKillPoints>[0];

  // More of impd's stand-ins, whose calls are points too. Take the wrapper again at each start of
  // impd, because the calls of the impd that starts after the kill are no points.
  readonly buildOptions?: (resolveWrapCall: () => WrapCall) => TestImpdOptions;
  readonly arrange: (
    ctx: TrialImpd,
    wrapCall: WrapCall,
  ) => Promise<{
    readonly run: () => Promise<unknown>;
    readonly beforeRestart?: (db: LoggedDatabase) => Promise<void>;
    readonly read: () => Promise<T>;
  }>;
}

export function runKillTrial<T>(trial: KillTrial<T>) {
  return runWithStack(async (stack) => {
    const points = buildKillPoints(trial.stopAt);

    const resolveWrapCall = (): WrapCall =>
      points.hasStopped() ? (_method, run) => run(new AbortController().signal) : points.wrapCall;

    const harness = await startTestImpd(stack, {
      ...trial.buildOptions?.(resolveWrapCall),
      wrapDatabase: points.wrapDatabase,
    });

    // The stand-in normally exposes its original connection separately from impd's database.
    const original = harness.db;

    const ctx: TrialImpd = Object.defineProperty(harness, 'db', {
      get: () => harness.impd.db,
    });

    const action = await trial.arrange(ctx, points.wrapCall);

    points.arm();

    await Promise.race([points.stopped, action.run()]);

    // a write after the action, such as the audit row of its call, is no point of it
    points.disarm();

    const killed = points.hasStopped();

    if (killed) {
      await points.stopped;

      await action.beforeRestart?.(original);
      await ctx.restartImpd();
    }

    return { killed, trace: points.trace, result: await action.read() };
  });
}
