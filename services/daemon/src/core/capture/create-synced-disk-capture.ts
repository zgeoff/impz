import invariant from 'tiny-invariant';
import { ImpdError } from '../../platform/errors/impd-error';
import { RefusalError } from '../errors/refusal-error';
import { buildInvalidStateRefusal } from '../state/build-invalid-state-refusal';
import { isHeldRecord } from '../turns/is-held-record';
import type { HeldRecord } from '../turns/types';
import type { CaptureDiskRequest, createCaptureOperation } from './create-capture-operation';
import { withDiskCapture } from './with-disk-capture';
import type { CaptureFreezer } from './with-disk-capture';

interface SyncedDiskCaptureDeps {
  readonly capture: ReturnType<typeof createCaptureOperation>['capture'];
  readonly monotonicNow: () => number;
  readonly requireRoom: () => Promise<void>;
  readonly requireRunning: (imp: HeldRecord) => Promise<HeldRecord>;
  readonly freezer: (imp: HeldRecord) => CaptureFreezer;
}

export function createSyncedDiskCapture(deps: Readonly<SyncedDiskCaptureDeps>) {
  const withSource = createCaptureSource(deps);

  return (imp: HeldRecord, request: Readonly<CaptureDiskRequest>) => {
    const { disk, onWarning, ...stored } = request;

    invariant(isHeldRecord(imp), 'Capture requires a live imp turn.');

    return deps.capture({ ...stored, impID: imp.id, diskBytes: imp.diskBytes }, async (copy) => {
      const { value, ...captured } = await withSource(imp, disk === 'best-effort', copy, onWarning);

      return { sizeBytes: value, ...captured };
    });
  };
}

function createCaptureSource(deps: Readonly<Omit<SyncedDiskCaptureDeps, 'capture'>>) {
  return async <T>(
    imp: HeldRecord,
    isBestEffort: boolean,
    copy: () => Promise<T>,
    onWarning?: CaptureDiskRequest['onWarning'],
  ) => {
    invariant(isHeldRecord(imp), 'Capture requires a live imp turn.');

    if (imp.state !== 'running' && imp.vmId !== null) {
      throw new ImpdError('VM_ALIVE', {
        message: 'Stop the surviving VM before capturing its disk.',
      });
    }

    await deps.requireRoom();

    const source = imp.state === 'sleeping' && !isBestEffort ? await deps.requireRunning(imp) : imp;

    invariant(isHeldRecord(source) && source.id === imp.id, 'Capture needs the same imp turn.');

    if (source.state === 'stopped' || source.state === 'error' || source.state === 'sleeping') {
      return {
        value: await copy(),
        isSynced: source.state !== 'sleeping' && (!isBestEffort || source.state === 'stopped'),
        wasPending: source.isIdentityResetPending,
      };
    }

    if (source.state !== 'running') {
      throw new RefusalError(
        buildInvalidStateRefusal(source.state, ['running', 'stopped', 'error'], 'capture the disk'),
      );
    }

    const disk = await withDiskCapture(deps.freezer(source), deps.monotonicNow, copy, {
      isBestEffort,
      onWarning,
    });

    return { ...disk, wasPending: source.isIdentityResetPending };
  };
}
