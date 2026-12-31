import { formatImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import { VmSurvivedError } from '../../../vm/imps-contract/vm-survived-error';
import { readMemoryCapturePlan } from '../../../vm/runtime/read-memory-capture-plan';
import type { HeldRecord } from '../../turns/types';
import { buildPlacement } from '../start/build-placement';
import type { Sleeps } from './create-sleeps';
import { readFailedVM } from './read-failed-vm';
import { readPluggedMib } from './read-plugged-mib';
import { readSleepRamMib } from './read-sleep-ram-mib';
import type { SleepsDependencies } from './types';

// a running imp's guest while a capture takes its memory
export interface PausedGuests {
  readonly readPlan: (imp: HeldRecord, trigger: string) => ReturnType<typeof readMemoryCapturePlan>;

  // holds the guest for the work, and writes on its row what a failure left of it
  readonly runHeld: <T>(imp: HeldRecord, work: () => Promise<T>) => Promise<T>;
  readonly writeFailure: (imp: HeldRecord, error: unknown) => Promise<void>;
}

export function createPausedGuests(
  deps: Readonly<SleepsDependencies> & Pick<Sleeps, 'runInSlot'>,
): PausedGuests {
  // A guest that runs again keeps its row. One that would neither resume nor stop may hold the disk,
  // so its row goes to error with the VM. One whose VM the capture's undo stopped is a stopped imp.
  const writeFailure = async (imp: HeldRecord, error: unknown): Promise<void> => {
    const handle = requireHandle(imp);
    const message = getErrorMessage(error).split('\n')[0] ?? '';

    const left = await readFailedVM(deps, imp.id, handle, error);

    if (left === 'running') {
      return;
    }

    if (left === 'unsettled') {
      getImpdLogger('imps')
        .with({ imp: imp.name, vmID: handle.vmId })
        .warning('could not confirm VM exit after a failed memory fork: {message}', { message });

      deps.holdSurvivor(imp, handle.vmId, undefined);

      await deps.updateState(imp, {
        kind: 'failed',
        survivor: handle.vmId,
        error:
          error instanceof VmSurvivedError
            ? `could not stop: ${message}`
            : `could not confirm VM exit after a failed fork: ${message}`,
      });

      return;
    }

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('its VM stopped after a failed memory fork: {message}', { message });

    const writeDrop = await deps.prepareMemoryDrop(imp.id);

    await deps.updateState(
      imp,
      { kind: 'stopped', unexpected: true, trigger: 'memory fork' },
      writeDrop,
    );
  };

  return {
    readPlan: (imp, trigger) => {
      const handle = requireHandle(imp);

      return readMemoryCapturePlan(
        {
          hasMemoryCapture: deps.vms.traits.hasMemoryCapture,
          identity: deps.identity,
          findPaths: deps.findPaths,
          readLease: deps.guestNetwork.readImpLease,
          readBase: deps.sleepMemory.readBase,
        },
        {
          imp,
          handle,
          placement: buildPlacement(imp),
          readPluggedMib: () => readPluggedMib(deps, imp, handle),
          readRamMib: () => readSleepRamMib(deps, handle),
          readSnapshotMetadata: async () => {
            const metadata = await deps.readSnapshotMetadata(handle);

            return metadata ?? {};
          },
        },
        trigger,
      );
    },
    runHeld: async (imp, work) => {
      const handle = requireHandle(imp);

      try {
        const result = await deps.runInSlot(() =>
          deps.vms.memoryCapture.runLive(handle, buildPlacement(imp), work),
        );

        // the snapshot reset the guest's vsock connections
        deps.inners.forget(imp.id);

        return result;
      } catch (error) {
        await writeFailure(imp, error);

        throw error;
      }
    },
    writeFailure,
  };
}

function requireHandle(imp: HeldRecord): VmHandle {
  invariant(imp.vmId !== null, `${formatImpRef(imp)} is running without a VM`);

  return buildFirecrackerHandle(imp.vmId);
}
