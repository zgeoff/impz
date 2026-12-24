import { defineOperation } from '@impz/durable';
import type {
  FinalStepOutput,
  OperationDefinition,
  StepContext,
  StepOutput,
  UndoContext,
} from '@impz/durable';
import * as z from 'zod';
import { RESTORE_KIND } from '../../imps/imps/restore-kind';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

// The steps read the checkpoint and the imp's state from here, because a restart finds the imp in
// the state that the cut left it in.
const RestoreParamsSchema = z.object({
  checkpointId: z.string(),
  storageKey: z.string(),
  stateBefore: z.enum(['running', 'sleeping', 'stopped', 'error']),
});

export type RestoreParams = z.infer<typeof RestoreParamsSchema>;

type RestoreContext = Readonly<StepContext<RestoreParams>>;

type RestoreUndoContext = Readonly<UndoContext<RestoreParams>>;

export interface RestoreSteps {
  readonly writeStage: (ctx: RestoreContext) => Promise<undefined>;
  readonly removeStage: (ctx: RestoreUndoContext) => Promise<void>;
  readonly haltGuest: (ctx: RestoreContext) => Promise<undefined>;
  readonly restartGuest: (ctx: RestoreUndoContext) => Promise<void>;
  readonly swapDisk: (ctx: RestoreContext) => Promise<FinalStepOutput<ImpTransaction>>;
  readonly bootGuest: (ctx: RestoreContext) => Promise<StepOutput<ImpTransaction>>;
}

export type RestoreOperation = OperationDefinition<RestoreParams, ImpTransaction>;

// Once the disk is swapped nothing brings the old one back, so the swap is the final step: a restart
// or a cancel before it leaves the old disk, and a restart after it goes on to the boot.
export function defineRestoreOperation(readSteps: () => RestoreSteps): RestoreOperation {
  return defineOperation<RestoreParams, ImpTransaction>({
    kind: RESTORE_KIND,
    isRecoveryDeferred: true,
    parseParams: (value) => RestoreParamsSchema.parse(value),
    steps: {
      stage: {
        onRestart: 'rerun',
        run: (ctx) => readSteps().writeStage(ctx),
        undo: (ctx) => readSteps().removeStage(ctx),
      },
      halt: {
        onRestart: 'rerun',
        run: (ctx) => readSteps().haltGuest(ctx),
        undo: (ctx) => readSteps().restartGuest(ctx),
      },
      swap: {
        isFinal: true,
        onRestart: 'rerun',
        run: (ctx) => readSteps().swapDisk(ctx),
      },
      boot: {
        onRestart: 'rerun',
        run: (ctx) => readSteps().bootGuest(ctx),
      },
    },
  });
}
