import { defineOperation } from '@impz/durable';
import type { StepDefinition } from '@impz/durable';
import invariant from 'tiny-invariant';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { FORCED_SLEEP_KIND, ForcedSleepParamsSchema } from './sleep-params';
import type { SleepParams } from './sleep-params';
import type { ForcedSleepParams, PrepareSleepRows } from './types';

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

export function defineSleeps(
  sleep: Parameters<typeof defineOperation<SleepParams, ImpTransaction>>[0] & {
    readonly steps: SleepSteps;
  },
  prepareSleepRows: PrepareSleepRows | undefined,
) {
  const steps = sleep.steps;

  const commitMemory: StepDefinition<
    SleepParams | ForcedSleepParams,
    ImpTransaction
  >['run'] = async (ctx) => {
    const committed = await steps.commitMemory.run(ctx);

    const params = ctx.params;
    const how = 'notice' in params ? params.notice.how : params.stopHow;

    if (how === undefined) {
      return committed;
    }

    const write = committed?.write;

    invariant(
      write && prepareSleepRows,
      'a sleep with a stop notice must commit memory and stop hooks',
    );

    const required = 'notice' in params ? params.notice.required : undefined;

    const rows = await prepareSleepRows(params.impId, how, required);

    return {
      write: async (trx) => {
        await write(trx);
        await rows(trx);
      },
    };
  };

  const definition = defineOperation<SleepParams, ImpTransaction>({
    ...sleep,
    steps: { ...steps, commitMemory: { onRestart: 'rerun', run: commitMemory } },
  });

  const forcedDefinition = defineOperation<ForcedSleepParams, ImpTransaction>({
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
        run: commitMemory,
      },
      removeGroup: { run: steps.removeGroup.run, onRestart: 'rerun', kind: 'after' },
    },
  });

  return { definition, forcedDefinition };
}
