import { defineOperation } from '@impz/durable';
import type { JsonValue, OperationDefinition, StepContext, UndoContext } from '@impz/durable';
import { toExactOptional } from '@zgeoff/std';
import * as z from 'zod';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

// the kind of the durable operation behind a create that a caller asks for
export const CREATE_KIND = 'imp.create';

// The create as its caller asked for it. A retry must match it, and the steps read the imp's row.
const CreateParamsSchema = z.record(z.string(), z.json());

export type CreateParams = Record<string, JsonValue>;

// a create's input as its operation keeps it, with no field that the caller left out
export function toCreateParams(input: Readonly<Record<string, unknown>>): CreateParams {
  return CreateParamsSchema.parse(toExactOptional(input));
}

export interface CreateSteps {
  readonly setupNetwork: (ctx: Readonly<StepContext<CreateParams>>) => Promise<undefined>;
  readonly copyDisk: (ctx: Readonly<StepContext<CreateParams>>) => Promise<undefined>;
  readonly boot: (ctx: Readonly<StepContext<CreateParams>>) => Promise<undefined>;
  readonly removeUnfinished: (ctx: Readonly<UndoContext<CreateParams>>) => Promise<void>;
}

export type CreateOperation = OperationDefinition<CreateParams, ImpTransaction>;

// Each step can run again after a restart, because it reads from the imp's row how far the last run
// came. The first step's undo removes the whole imp, so the steps after it need none.
export function defineCreateOperation(readSteps: () => CreateSteps): CreateOperation {
  return defineOperation<CreateParams, ImpTransaction>({
    kind: CREATE_KIND,
    isRecoveryDeferred: true,
    parseParams: (value) => CreateParamsSchema.parse(value),
    steps: {
      network: {
        onRestart: 'rerun',
        run: async (ctx) => {
          // before the first claim, so a step that fails halfway is undone too
          await ctx.writeUndo({});

          return readSteps().setupNetwork(ctx);
        },
        undo: (ctx) => readSteps().removeUnfinished(ctx),
      },
      disk: {
        onRestart: 'rerun',
        run: (ctx) => readSteps().copyDisk(ctx),
      },
      boot: {
        onRestart: 'rerun',
        run: (ctx) => readSteps().boot(ctx),
      },
    },
  });
}
