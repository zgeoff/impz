import type { StageMark, Swap } from '@impz/daemon/host/core/disk-driver';
import type { FilesID } from '@impz/daemon/host/core/types';
import type { ImpFact } from './decide-imp-change';
import type { OperationSteps, StepContext } from './operation-step';

// stored with the operation, before its first step
export interface RestoreParams {
  readonly files: FilesID;

  // the files came from another imp, or from this one before its guest had an identity
  readonly needsNewIdentity: boolean;
  readonly before: 'running' | 'sleeping' | 'stopped' | 'error';
}

// the core binds these to the imp and to the stage that is named for the operation
export interface RestoreCalls {
  // as the row says now
  readonly readVmID: () => Promise<string | null>;
  readonly stageDisk: () => Promise<StageMark>;

  // the result that the step "stage" committed
  readonly readStageMark: () => Promise<StageMark>;
  readonly dropStage: () => Promise<void>;
  readonly swapDisk: (mark: StageMark) => Promise<Swap>;
  readonly stopVm: (vmID: string) => Promise<'stopped' | 'survived'>;

  // A stored operation of its own under this one. It finds a guest that already runs. A boot that
  // fails has undone itself and answers "failed", and one that is refused answers "stopped".
  readonly boot: () => Promise<ImpFact>;
  readonly isVmRunning: (vmID: string) => Promise<boolean>;
  readonly logFailure: (step: string, error: unknown) => void;
}

export type RestoreContext = StepContext<RestoreParams> & RestoreCalls;

// the kind "imp.restore"; the core turns each fact into the write that commits with it
export const RESTORE_STEPS = {
  // the guest still runs, so a copy that fails costs it nothing
  stage: {
    onRestart: 'rerun',
    run: async (context) => {
      const mark = await context.stageDisk();

      return { result: mark, write: null };
    },
    undo: async (context) => {
      await context.dropStage();

      return null;
    },
  },
  halt: {
    onRestart: 'rerun',
    run: async (context) => {
      const vmID = await context.readVmID();

      // asleep or stopped: its memory stays until the swap
      if (vmID === null) {
        return { write: null };
      }

      const end = await context.stopVm(vmID);

      if (end === 'survived') {
        throw new Error('its VM will not die, so its disk stays as it is');
      }

      return { write: { kind: 'stopped', vmID, cause: 'a restore' } };
    },
    undo: async (context) => {
      if (context.params.before !== 'running') {
        return null;
      }

      const vmID = await context.readVmID();

      if (vmID === null) {
        return context.boot();
      }

      const isRunning = await context.isVmRunning(vmID);

      // the stop never began
      if (isRunning) {
        return null;
      }

      const end = await context.stopVm(vmID);

      // a half-dead VM may hold the disk, so nothing boots beside it
      if (end === 'survived') {
        const error = 'its VM would not stop for a restore';

        return { kind: 'failed', vmID, error, isVmGone: false };
      }

      return context.boot();
    },
  },
  swap: {
    kind: 'final',
    onRestart: 'rerun',
    run: async (context) => {
      const vmID = await context.readVmID();

      if (vmID !== null) {
        return { kind: 'unchanged', why: 'a VM still has the old disk' };
      }

      const mark = await context.readStageMark();
      const swap = await context.swapDisk(mark);

      if (swap.kind !== 'swapped') {
        return swap;
      }

      return {
        kind: 'done',
        write: {
          kind: 'disk-swapped',
          diskBytes: swap.diskBytes,
          needs: swap.needsFiles ? context.params.files : null,
          needsNewIdentity: context.params.needsNewIdentity,
        },
      };
    },
  },
  boot: {
    kind: 'after',
    onRestart: 'rerun',
    run: async (context) => {
      const wasAwake = context.params.before === 'running' || context.params.before === 'sleeping';

      return { write: wasAwake ? await context.boot() : null };
    },
  },

  // The old disk goes. A failure is only logged: the next sweep clears a stage whose work has ended,
  // and must not park an imp that is well.
  clear: {
    kind: 'after',
    onRestart: 'rerun',
    run: async (context) => {
      try {
        await context.dropStage();
      } catch (error) {
        context.logFailure('clear', error);
      }

      return { write: null };
    },
  },
} as const satisfies OperationSteps<RestoreContext, ImpFact>;
