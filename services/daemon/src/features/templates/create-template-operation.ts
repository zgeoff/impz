import { OperationStepError, defineOperation } from '@impz/durable';
import type { DurableTransaction, OperationRunner } from '@impz/durable';
import { isRecord, toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';

const Params = z.object({ key: z.string() });

// the imp that the work is about, and who asked for it
export interface TemplateWork {
  readonly impID: string;
  readonly startedBy: string;
}

interface TemplateOperationDeps {
  readonly findRunner: () => Pick<OperationRunner<DurableTransaction>, 'start' | 'run'>;
  readonly newID: () => string;
}

// One stored operation covers the copy of the disk and the name, so it never says that it succeeded
// before the image has its name. What the caller may do lives in memory, so a cut one fails.
export function createTemplateOperation(deps: TemplateOperationDeps) {
  const underWay = new Map<string, (signal: AbortSignal) => Promise<void>>();

  const definition = defineOperation<z.infer<typeof Params>, DurableTransaction>({
    kind: 'template.make',
    parseParams: (value) => Params.parse(value),
    steps: {
      make: {
        onRestart: 'fail',
        run: async (ctx) => {
          const make = underWay.get(ctx.params.key);

          invariant(make, 'The call that asked for the template is gone.');

          await make(ctx.signal);

          return {};
        },
      },
    },
  });

  const run = async <T>(
    work: TemplateWork,
    make: (signal: AbortSignal) => Promise<T | Refused>,
  ): Promise<T | Refused> => {
    const key = deps.newID();
    const outcome: { settled?: PromiseSettledResult<T | Refused> } = {};

    underWay.set(key, async (signal) => {
      const settled = await toSettledResult(make(signal));

      outcome.settled = settled;

      if (settled.status === 'rejected') {
        throw toStepError(settled.reason);
      }

      if (isRefused(settled.value)) {
        throw new OperationStepError(settled.value.code, settled.value.message);
      }
    });

    try {
      const runner = deps.findRunner();

      const queued = await runner.start(definition, {
        params: { key },
        targetId: work.impID,
        principal: work.startedBy,
        parentId: null,
        retryKey: null,
      });

      await runner.run(queued.operationId);
    } finally {
      underWay.delete(key);
    }

    if (outcome.settled === undefined) {
      return buildCancelledRefusal();
    }

    if (outcome.settled.status === 'rejected') {
      throw outcome.settled.reason;
    }

    return outcome.settled.value;
  };

  return { definition, run };
}

export function buildCancelledRefusal(): Refused {
  return buildRefused('CANCELLED', 'The operation was cancelled, so no template was made.');
}

function toStepError(error: unknown): unknown {
  return error instanceof Error && isRecord(error) && typeof error['code'] === 'string'
    ? new OperationStepError(error['code'], error.message, { cause: error })
    : error;
}
