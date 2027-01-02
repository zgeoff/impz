import { ImpdError } from '../../../platform/errors/impd-error';
import type { VmDriver } from '../../drivers/vm/types';
import { buildDiskTooSmallRefusal } from '../../errors/build-disk-too-small-refusal';
import type { ImpRecord } from '../../rows/list-imps';
import { buildInvalidStateRefusal } from '../../state/build-invalid-state-refusal';
import { buildRefused, isRefused } from '../../tables/refused';
import type { Refused } from '../../tables/refused';
import type { ImpTurns } from '../../turns/create-imp-turns';
import type { HeldRecord } from '../../turns/types';
import type { CallAsk, CheckAsk } from '../../write-imp/ask';
import { buildWorkCaller } from '../../write-imp/build-work-caller';
import type { createGrowOperation } from './create-grow-operation';
import { fitGuestDisk } from './fit-guest-disk';
import { fitHostDisk } from './fit-host-disk';
import type { GrowCalls, StoppedDiskFit } from './types';

interface ResizeDeps extends StoppedDiskFit, Omit<GrowCalls, 'fitGuest' | 'fitHost'> {
  readonly grows: ReturnType<typeof createGrowOperation>;
  readonly turns: Pick<ImpTurns, 'withImp'>;
  readonly checkAsk: CheckAsk;
  readonly diskBudget: { readonly requireRoom: (bytes: number) => Promise<void> };
  readonly vms: Pick<VmDriver, 'growDisk' | 'probeDiskFree'>;
}

export interface Resizes {
  readonly resizeDisk: (ask: CallAsk, diskMib: number) => Promise<ImpRecord | Refused>;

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
    resizeDisk: (ask, diskMib) =>
      deps.turns.withImp(ask, async (imp) => {
        const diskBytes = resolveTargetBytes(imp, diskMib);

        if (isRefused(diskBytes)) {
          return diskBytes;
        }

        if (diskBytes === imp.diskBytes) {
          return imp;
        }

        // The disk is sparse. Only admission checks the reserve, never replay.
        await deps.diskBudget.requireRoom(0);

        return deps.grows.start(imp, diskBytes, buildWorkCaller(deps, ask, imp), calls);
      }),
    resumeGrow: (imp, operationID) => deps.grows.runHeld(imp, operationID, calls),
  };
}

const MIB = 1024 * 1024;

function resolveTargetBytes(imp: ImpRecord, diskMib: number): number | Refused {
  if (imp.state === 'creating') {
    return buildInvalidStateRefusal(
      imp.state,
      ['running', 'sleeping', 'stopped', 'error'],
      'resize',
    );
  }

  if (imp.state !== 'running' && imp.vmId !== null) {
    throw new ImpdError('VM_ALIVE', {
      message: 'Stop the surviving VM before resizing its disk.',
    });
  }

  const diskBytes = diskMib * MIB;

  if (!Number.isSafeInteger(diskBytes)) {
    return buildRefused('BAD_REQUEST', 'The requested disk size is too large.');
  }

  return diskBytes < imp.diskBytes
    ? buildDiskTooSmallRefusal(diskBytes, imp.diskBytes, 'the disk now; a disk only grows')
    : diskBytes;
}
