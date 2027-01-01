import { OperationStepError, defineOperation } from '@impz/durable';
import type { DurableTransaction, JsonValue, OperationDefinition } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import * as z from 'zod';
import { BackupError } from './backup-error';
import type { BackupPorts } from './types';

const ParamsSchema = z.strictObject({ key: z.string() });

type Params = z.infer<typeof ParamsSchema>;

type BackupWork = (signal: AbortSignal) => Promise<JsonValue>;

export type BackupWorkName = 'run' | 'restore' | 'check';

// what to do about work that a restart of impd cut
const INTERRUPTIONS = {
  run: 'impd stopped before the backup ended. The next one runs on its schedule.',
  restore:
    'impd stopped before the restore ended, and the imps that came back stay. Run a restore of every imp again, and it brings back the rest. Run a restore of one imp again only if the imp is not here.',
  check: 'impd stopped before the check ended; run it again.',
} as const satisfies Readonly<Record<BackupWorkName, string>>;

interface BackupOperationsDeps extends Pick<BackupPorts, 'readErrorCode'> {
  readonly newID: () => string;
}

// Each run, restore and check that a caller asks for is one stored operation. Its work lives in
// memory, so a restart ends it as failed.
export function createBackupOperations(deps: BackupOperationsDeps) {
  const underWay = new Map<string, BackupWork>();

  // the operation keeps the code and the words of an error that is meant for the caller
  const runCoded = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      const code = error instanceof BackupError ? error.code : deps.readErrorCode(error);

      throw code === null
        ? error
        : new OperationStepError(code, getErrorMessage(error), { cause: error });
    }
  };

  const defineWork = (name: BackupWorkName): OperationDefinition<Params, DurableTransaction> =>
    defineOperation<Params, DurableTransaction>({
      kind: `backup.${name}`,
      parseParams: (value) => ParamsSchema.parse(value),
      steps: {
        [name]: {
          onRestart: 'fail',
          run: async (ctx) => {
            const work = underWay.get(ctx.params.key);

            // a restart can also fall between the storing of the work and its first step
            if (work === undefined) {
              throw new OperationStepError('INTERRUPTED', INTERRUPTIONS[name]);
            }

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
      const key = deps.newID();

      underWay.set(key, work);

      try {
        return await store(definitions[name], { key });
      } finally {
        underWay.delete(key);
      }
    },
  };
}
