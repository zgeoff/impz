import type { SlotAddress } from '../net/derive-slot-address';
import type { TapDevices } from '../net/tap-devices';
import type { AttachmentDriver } from './attachment-driver';
import type { SlotLease } from './types';

export interface HostTapDriverDeps {
  readonly taps: TapDevices;
  readonly findAddress: (slot: number) => SlotAddress;

  // the jail user that owns the tap of the imp, or null
  readonly readOwner: (
    impId: string,
  ) => Promise<{ readonly uid: number; readonly gid: number } | null>;
}

export function createHostTapDriver(deps: Readonly<HostTapDriverDeps>): AttachmentDriver {
  const setup = async (lease: SlotLease): Promise<SlotLease> => {
    const owner = await deps.readOwner(lease.impId);

    await deps.taps.setupTap(deps.findAddress(lease.slot), owner);

    return lease;
  };

  return {
    canClose: false,
    buildAttachment: (slot) => ({ kind: 'host-tap', tap: deps.findAddress(slot).tap }),
    setup,
    open: () => Promise.resolve(),
    restore: async (lease, isImpRunning) => {
      if (lease.state === 'open' && isImpRunning) {
        await setup(lease);
      }
    },
    remove: async (lease) => {
      if (lease.attachment.kind !== 'host-tap') {
        throw new Error(`the host-tap network cannot release a ${lease.attachment.kind} lease`);
      }

      await deps.taps.removeTap(lease.attachment.tap);
    },
  };
}
