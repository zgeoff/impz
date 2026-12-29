import { defineOperation } from '@impz/durable';
import type { JsonValue, OperationDefinition, StepContext, UndoContext } from '@impz/durable';
import * as z from 'zod';
import { CREATE_KIND } from '../../platform/db/operations/constants';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

export { CREATE_KIND } from '../../platform/db/operations/constants';

// The create as its caller asked for it. A retry must match it, and the steps read the imp's row.
export const CreateParamsSchema = z.record(z.string(), z.json());

export type CreateParams = Record<string, JsonValue>;

export interface CreateSteps {
  readonly setupNetwork: (ctx: Readonly<StepContext<CreateParams>>) => Promise<undefined>;
  readonly copyDisk: (ctx: Readonly<StepContext<CreateParams>>) => Promise<undefined>;
  readonly boot: (ctx: Readonly<StepContext<CreateParams>>) => Promise<undefined>;
  readonly removeUnfinished: (ctx: Readonly<UndoContext<CreateParams>>) => Promise<void>;
}

export type CreateOperation = OperationDefinition<CreateParams, ImpTransaction>;

// Each step can run again after a restart, because it reads from the imp's row how far the last run
// came. The first step's undo removes the whole imp, so the steps after it need none. The create is
// queued with that undo's record, because the imp's row commits before any step starts.
export function defineCreateOperation(readSteps: () => CreateSteps): CreateOperation {
  return defineOperation<CreateParams, ImpTransaction>({
    kind: CREATE_KIND,
    isRecoveryDeferred: true,
    parseParams: (value) => CreateParamsSchema.parse(value),
    steps: {
      network: {
        onRestart: 'rerun',
        run: (ctx) => readSteps().setupNetwork(ctx),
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
