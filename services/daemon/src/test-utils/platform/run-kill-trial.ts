import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { ImpDatabase } from '../../platform/db/open-database';
import { buildKillPoints } from './build-kill-points';
import { runWithStack } from './run-with-stack';

type TrialImpd = Omit<TestImpd, 'db'> & { readonly db: ImpDatabase };

interface KillTrial<T> {
  readonly stopAt: Parameters<typeof buildKillPoints>[0];
  readonly arrange: (
    ctx: TrialImpd,
    wrapCall: ReturnType<typeof buildKillPoints>['wrapCall'],
  ) => Promise<{
    readonly run: () => Promise<unknown>;
    readonly beforeRestart?: (db: ImpDatabase) => Promise<void>;
    readonly read: () => Promise<T>;
  }>;
}

export function runKillTrial<T>(trial: KillTrial<T>) {
  return runWithStack(async (stack) => {
    const points = buildKillPoints(trial.stopAt);

    const harness = await startTestImpd(stack, { wrapDatabase: points.wrapDatabase });

    // The stand-in normally exposes its original connection separately from impd's database.
    const original = harness.db;

    const ctx: TrialImpd = Object.defineProperty(harness, 'db', {
      get: () => harness.impd.db,
    });

    const action = await trial.arrange(ctx, points.wrapCall);

    points.arm();

    await Promise.race([points.stopped, action.run()]);

    const killed = points.hasStopped();

    if (killed) {
      await points.stopped;

      await action.beforeRestart?.(original);
      await ctx.restartImpd();
    }

    return { killed, trace: points.trace, result: await action.read() };
  });
}
