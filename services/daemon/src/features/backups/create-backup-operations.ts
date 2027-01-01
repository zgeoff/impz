import { OperationStepError, defineOperation } from '@impz/durable';
import type { DurableTransaction, JsonValue, OperationDefinition } from '@impz/durable';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { ImpdError } from '../../platform/errors/impd-error';

const ParamsSchema = z.strictObject({ key: z.string() });

type Params = z.infer<typeof ParamsSchema>;

type BackupWork = (signal: AbortSignal) => Promise<JsonValue>;

export type BackupWorkName = 'run' | 'restore' | 'check';

// what to do about work that a restart of impd cut
const INTERRUPTIONS = {
  run: 'impd stopped before the backup ended. The next one runs on its schedule.',
  restore:
    'impd stopped before the restore ended, and the imps that came back stay; run the same restore again.',
  check: 'impd stopped before the check ended; run it again.',
} as const satisfies Readonly<Record<BackupWorkName, string>>;

// Each run, restore and check that a caller asks for is one stored operation. Its work lives in
// memory, so a restart ends it as failed.
export function createBackupOperations(newID: () => string) {
  const underWay = new Map<string, BackupWork>();

  const defineWork = (name: BackupWorkName): OperationDefinition<Params, DurableTransaction> =>
    defineOperation<Params, DurableTransaction>({
      kind: `backup.${name}`,
      parseParams: (value) => ParamsSchema.parse(value),
      steps: {
        [name]: {
          onRestart: 'fail',
          run: async (ctx) => {
            const work = underWay.get(ctx.params.key);

            invariant(work, `The call that asked for the ${name} is gone.`);

            return { result: await runCoded(() => work(ctx.signal)) };
          },
        },
      },
    });

  const definitions = {
    run: defineWork('run'),
    restore: defineWork('restore'),
    check: defineWork('check'),
  };

  return {
    definitions,
    interruptions: new Map(
      (['run', 'restore', 'check'] as const).map((name) => [
        definitions[name].kind,
        INTERRUPTIONS[name],
      ]),
    ),

    // `store` stores the operation and waits for its end, while the work is there for its step
    runStored: async <T>(
      name: BackupWorkName,
      work: BackupWork,
      store: (
        definition: OperationDefinition<Params, DurableTransaction>,
        params: Params,
      ) => Promise<T>,
    ): Promise<T> => {
      const key = newID();

      underWay.set(key, work);

      try {
        return await store(definitions[name], { key });
      } finally {
        underWay.delete(key);
      }
    },
  };
}

// the operation keeps the code and the words of an error that is meant for the caller
async function runCoded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw error instanceof ImpdError
      ? new OperationStepError(String(error.code), error.message, { cause: error })
      : error;
  }
}
