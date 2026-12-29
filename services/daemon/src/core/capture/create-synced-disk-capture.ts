import invariant from 'tiny-invariant';
import { buildInvalidStateError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { isHeldRecord } from '../turns/is-held-record';
import type { HeldRecord } from '../turns/types';
import type { CaptureDiskRequest, createCaptureOperation } from './create-capture-operation';
import { withSyncedCapture } from './with-synced-capture';
import type { CaptureFreezer } from './with-synced-capture';

interface SyncedDiskCaptureDeps {
  readonly capture: ReturnType<typeof createCaptureOperation>['capture'];
  readonly monotonicNow: () => number;
  readonly requireRoom: () => Promise<void>;
  readonly requireRunning: (imp: HeldRecord) => Promise<HeldRecord>;
  readonly freezer: (imp: HeldRecord) => CaptureFreezer;
}

export function createSyncedDiskCapture(deps: Readonly<SyncedDiskCaptureDeps>) {
  return async (imp: HeldRecord, request: Readonly<CaptureDiskRequest>) => {
    invariant(isHeldRecord(imp), 'Capture requires a live imp turn.');

    if (imp.state !== 'running' && imp.vmId !== null) {
      throw new ImpdError('VM_ALIVE', {
        message: 'Stop the surviving VM before capturing its disk.',
      });
    }

    await deps.capture({ ...request, impID: imp.id, diskBytes: imp.diskBytes }, async (copy) => {
      await deps.requireRoom();

      const source = imp.state === 'sleeping' ? await deps.requireRunning(imp) : imp;

      invariant(isHeldRecord(source) && source.id === imp.id, 'Capture needs the same imp turn.');

      if (source.state === 'stopped' || source.state === 'error') {
        return { sizeBytes: await copy(), wasPending: source.isIdentityResetPending };
      }

      if (source.state !== 'running') {
        throw buildInvalidStateError(
          source.state,
          ['running', 'stopped', 'error'],
          'capture the disk',
        );
      }

      const sizeBytes = await withSyncedCapture(deps.freezer(source), deps.monotonicNow, copy);

      return { sizeBytes, wasPending: source.isIdentityResetPending };
    });
  };
}
