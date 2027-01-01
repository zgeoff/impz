import { ERROR_STATUS_MAP } from '@impz/api';
import { OperationStepError, defineOperation } from '@impz/durable';
import type { DurableTransaction, OperationRunner } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { isRecord, toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { TemplateSteps, TemplateWork } from './types';

const Params = z.object({ key: z.string() });

interface TemplateRunner extends Pick<OperationRunner<DurableTransaction>, 'start' | 'run'> {
  // hears the ID of an operation once it is stored
  readonly noteStored: (operationID: string) => void;
}

interface StepFailure {
  readonly code: string;
  readonly why: string;
}

interface WorkUnderWay {
  readonly copy: (signal: AbortSignal) => Promise<StepFailure | null>;
  readonly dropCopy: () => Promise<void>;
  readonly publish: () => Promise<StepFailure | null>;
}

// One stored operation covers the copy of the disk and the name, so it never says that it succeeded
// before the image has its name. The name is the final step, and no cancel lands once that has begun.
// What the caller may do lives in memory, so a cut operation fails.
export function createTemplateOperation(newID: () => string) {
  const underWay = new Map<string, WorkUnderWay>();

  const definition = defineOperation<z.infer<typeof Params>, DurableTransaction>({
    kind: 'template.make',
    parseParams: (value) => Params.parse(value),
    steps: {
      copy: {
        onRestart: 'fail',
        run: async (ctx) => {
          const work = underWay.get(ctx.params.key);

          invariant(work, 'The call that asked for the template is gone.');

          const failure = await work.copy(ctx.signal);

          if (failure !== null) {
            throw new OperationStepError(failure.code, failure.why);
          }

          return {};
        },

        // after a restart the images service drops the files that got no name
        undo: async (ctx) => {
          await underWay.get(ctx.params.key)?.dropCopy();
        },
      },
      publish: {
        kind: 'final',
        onRestart: 'rerun',
        run: async (ctx) => {
          const work = underWay.get(ctx.params.key);

          const failure =
            work === undefined
              ? {
                  code: 'interrupted',
                  why: 'impd restarted while it named the image; look for the name in the list of images, and make the template again if it is missing',
                }
              : await work.publish();

          return failure === null
            ? { kind: 'done' }
            : { kind: 'failed', ...failure, write: () => Promise.resolve() };
        },
      },
    },
  });

  // the runner is made from the definition of every operation, so it comes with each run
  const run = async <Copied, Image>(
    runner: TemplateRunner,
    work: TemplateWork,
    steps: TemplateSteps<Copied, Image>,
  ): Promise<Image | Refused> => {
    const key = newID();
    const state: { copied?: Copied; ended?: PromiseSettledResult<Image | Refused> } = {};

    underWay.set(key, {
      copy: async (signal) => {
        const copied = await toSettledResult(steps.copy(signal));

        if (copied.status === 'rejected') {
          state.ended = signal.aborted ? buildCancelled() : copied;

          return toStepFailure(copied.reason);
        }

        if (isRefused(copied.value)) {
          state.ended = signal.aborted
            ? buildCancelled()
            : { status: 'fulfilled', value: copied.value };

          return { code: copied.value.code, why: copied.value.message };
        }

        state.copied = copied.value;

        return null;
      },
      dropCopy: steps.dropCopy,
      publish: async () => {
        invariant(state.copied !== undefined, 'The disk is copied before its files get a name.');

        const published = await toSettledResult(steps.publish(state.copied));

        state.ended = published;

        if (published.status === 'rejected') {
          return toStepFailure(published.reason);
        }

        return isRefused(published.value) ? toStepFailure(published.value) : null;
      },
    });

    try {
      const queued = await runner.start(definition, {
        params: { key },
        targetId: work.impID,
        principal: work.startedBy,
        parentId: null,
        retryKey: null,
      });

      runner.noteStored(queued.operationId);

      await runner.run(queued.operationId);
    } finally {
      underWay.delete(key);
    }

    // a cancel leaves a copy with no name, or no copy
    const ended = state.ended ?? buildCancelled();

    if (ended.status === 'rejected') {
      throw ended.reason;
    }

    return ended.value;
  };

  return { definition, run };
}

function buildCancelled(): PromiseFulfilledResult<Refused> {
  return {
    status: 'fulfilled',
    value: buildRefused('CANCELLED', 'The operation was cancelled, so no template was made.'),
  };
}

// an error with no code of the API, such as a file's ENOENT, tells its text to the log alone
function toStepFailure(error: unknown): StepFailure {
  const code = isRecord(error) ? String(error['code']) : '';

  return {
    code: Object.hasOwn(ERROR_STATUS_MAP, code) ? code : 'step_failed',
    why: isRefused(error) ? error.message : getErrorMessage(error),
  };
}
