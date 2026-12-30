import { defineOperation } from '@impz/durable';
import { CREATE_KIND } from '../../platform/db/operations/constants';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { CreateParamsSchema } from './create-params-schema';
import type { CreateOperation, CreateParams, CreateSteps } from './types';

// Each step can run again after a restart, because it reads from the imp's row how far the last run
// came. The disk's undo removes the whole imp, so the boot needs none. The create is queued with
// that undo's record, because the imp's row commits before any step starts.
export function defineCreateOperation(readSteps: () => CreateSteps): CreateOperation {
  return defineOperation<CreateParams, ImpTransaction>({
    kind: CREATE_KIND,
    isRecoveryDeferred: true,
    parseParams: (value) => CreateParamsSchema.parse(value),
    steps: {
      disk: {
        onRestart: 'rerun',
        run: (ctx) => readSteps().setUpDisk(ctx),
        undo: (ctx) => readSteps().removeUnfinished(ctx),
      },
      boot: {
        onRestart: 'rerun',
        run: (ctx) => readSteps().boot(ctx),
      },
      finish: {
        kind: 'final',
        onRestart: 'rerun',
        run: (ctx) => readSteps().finish(ctx),
      },
    },
  });
}
