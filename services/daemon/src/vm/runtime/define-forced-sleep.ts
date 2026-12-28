import { defineOperation } from '@impz/durable';
import type { StepDefinition } from '@impz/durable';
import invariant from 'tiny-invariant';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { FORCED_SLEEP_KIND, ForcedSleepParamsSchema } from './sleep-params';
import type { SleepParams } from './sleep-params';
import type { ForcedSleepParams, PrepareForcedSleep } from './types';

type SleepSteps = Readonly<
  Record<
    | 'checkMemory'
    | 'copyMemoryBase'
    | 'pause'
    | 'writeMemory'
    | 'stop'
    | 'commitMemory'
    | 'removeGroup',
    StepDefinition<SleepParams, ImpTransaction>
  >
>;

export function defineForcedSleep(
  steps: SleepSteps,
  prepareForcedSleep: PrepareForcedSleep | undefined,
) {
  return defineOperation<ForcedSleepParams, ImpTransaction>({
    kind: FORCED_SLEEP_KIND,
    parseParams: (value) => ForcedSleepParamsSchema.parse(value),
    steps: {
      ...steps,

      // Once the snapshot is whole, even a failure to record the stop must leave it for retry.
      stop: {
        kind: 'final',
        onRestart: 'rerun',
        refreshOnRetry: true,
        run: async (ctx) => {
          await steps.stop.run(ctx);

          return { kind: 'done' };
        },
      },
      commitMemory: {
        kind: 'after',
        onRestart: 'rerun',
        refreshOnRetry: true,
        run: async (ctx) => {
          const committed = await steps.commitMemory.run(ctx);

          const write = committed?.write;

          invariant(
            write && prepareForcedSleep,
            'a forced sleep must commit memory and stop hooks',
          );

          const release = await prepareForcedSleep(ctx.params.impId, ctx.params.notice.required);

          return {
            write: async (trx) => {
              await write(trx);
              await release(trx);
            },
          };
        },
      },
      removeGroup: { run: steps.removeGroup.run, onRestart: 'rerun', kind: 'after' },
    },
  });
}
