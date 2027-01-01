import type { ImpRecord } from '../../../platform/db/list-imps';
import { buildDiskTooSmallError } from '../../../platform/errors/build-disk-too-small-error';
import { buildInvalidStateError } from '../../../platform/errors/build-not-found-error';
import { ImpdError } from '../../../platform/errors/impd-error';
import type { VmDriver } from '../../drivers/vm/types';
import type { ImpTurns } from '../../turns/create-imp-turns';
import type { HeldRecord } from '../../turns/types';
import type { CheckedTarget, RequireCheck } from '../../write-imp/ask';
import { buildWorkCaller } from '../../write-imp/build-work-caller';
import type { createGrowOperation } from './create-grow-operation';
import { fitGuestDisk } from './fit-guest-disk';
import { fitHostDisk } from './fit-host-disk';
import type { StoppedDiskFit } from './types';

type GrowOperation = ReturnType<typeof createGrowOperation>;

type GrowCalls = Parameters<GrowOperation['start']>[3];

interface ResizeDeps extends StoppedDiskFit, Omit<GrowCalls, 'fitGuest' | 'fitHost'> {
  readonly grows: GrowOperation;
  readonly turns: Pick<ImpTurns, 'withImp'>;
  readonly requireCheck: RequireCheck;
  readonly diskBudget: { readonly requireRoom: (bytes: number) => Promise<void> };
  readonly vms: Pick<VmDriver, 'growDisk' | 'probeDiskFree'>;
}

export interface Resizes {
  readonly resizeDisk: (target: CheckedTarget, diskMib: number) => Promise<ImpRecord>;

  // goes on with a growth that a restart cut, under its imp's turn
  readonly resumeGrow: (imp: HeldRecord, operationID: string) => Promise<void>;
}

export function createResizes(deps: ResizeDeps): Resizes {
  const calls: GrowCalls = {
    ids: deps.ids,
    findRunner: deps.findRunner,
    db: deps.db,
    disk: deps.disk,
    waitForWriter: deps.waitForWriter,
    fitGuest: (imp) => fitGuestDisk(deps.vms, imp),
    fitHost: (imp) => fitHostDisk(deps, imp),
  };

  return {
    resizeDisk: (target, diskMib) =>
      deps.turns.withImp(target, async (imp) => {
        const diskBytes = getTargetBytes(imp, diskMib);

        if (diskBytes === imp.diskBytes) {
          return imp;
        }

        // The disk is sparse. Only admission checks the reserve, never replay.
        await deps.diskBudget.requireRoom(0);

        return deps.grows.start(imp, diskBytes, buildWorkCaller(deps, target, imp), calls);
      }),
    resumeGrow: (imp, operationID) => deps.grows.runHeld(imp, operationID, calls),
  };
}

const MIB = 1024 * 1024;

// Refuses a size that the imp's disk can't take now
function getTargetBytes(imp: ImpRecord, diskMib: number): number {
  if (imp.state === 'creating') {
    throw buildInvalidStateError(imp.state, ['running', 'sleeping', 'stopped', 'error'], 'resize');
  }

  if (imp.state !== 'running' && imp.vmId !== null) {
    throw new ImpdError('VM_ALIVE', {
      message: 'Stop the surviving VM before resizing its disk.',
    });
  }

  const diskBytes = diskMib * MIB;

  if (!Number.isSafeInteger(diskBytes)) {
    throw new ImpdError('BAD_REQUEST', { message: 'The requested disk size is too large.' });
  }

  if (diskBytes < imp.diskBytes) {
    throw buildDiskTooSmallError(diskBytes, imp.diskBytes, 'the disk now; a disk only grows');
  }

  return diskBytes;
}
