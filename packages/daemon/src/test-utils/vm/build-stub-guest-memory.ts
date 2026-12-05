import type { GuestMemory } from '../../vm/backends/firecracker/vm-runner';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';

interface StubGuest {
  baseMib: number;
  pluggedMib: number;
  requestedMib: number;
  usedMib: number;

  regionMib: number;

  unplugFloorMib: number;

  isSlow: boolean;

  pluggedOnReads: readonly number[];

  isAnswerLost: boolean;

  lostReadsAfterRequest: number;

  staleStats: { readonly totalMib: number; readonly availableMib: number } | null;

  // the guest's cumulative swap-in and swap-out in MiB and major faults, which a test moves between ticks; a
  // field that is absent is one the guest's statistics carry none of
  swap: { inMib?: number; outMib?: number; majorFaults?: number } | null;
}

const BLOCK_MIB = 2;

export function buildStubGuestMemory() {
  const guests = new Map<string, StubGuest>();

  const requests: number[] = [];

  const lostReads = new Map<string, number>();

  const readGuest = (handle: VmHandle): Promise<StubGuest> => {
    const guest = guests.get(handle.vmId);

    return guest === undefined ? Promise.reject(new Error('no such VM')) : Promise.resolve(guest);
  };

  return {
    requests,

    addGuest: (handle: VmHandle, guest: Partial<StubGuest> = {}): StubGuest => {
      const added: StubGuest = {
        baseMib: 512,
        pluggedMib: 0,
        requestedMib: 0,
        usedMib: 300,
        regionMib: 1024,
        unplugFloorMib: 0,
        isSlow: false,
        pluggedOnReads: [],
        isAnswerLost: false,
        lostReadsAfterRequest: 0,
        staleStats: null,
        swap: { inMib: 0 },
        ...guest,
      };

      guests.set(handle.vmId, added);

      return added;
    },
    hotplug: {
      readGuestMemory: async (handle: VmHandle): Promise<GuestMemory> => {
        const guest = await readGuest(handle);

        const lost = lostReads.get(handle.vmId) ?? 0;

        if (lost > 0) {
          lostReads.set(handle.vmId, lost - 1);
          throw new Error('firecracker GET /hotplug/memory: no answer within 1000 ms');
        }

        const [scriptedMib, ...laterMib] = guest.pluggedOnReads;

        guest.pluggedOnReads = laterMib;

        if (scriptedMib !== undefined) {
          guest.pluggedMib = scriptedMib;
        } else if (!guest.isSlow) {
          guest.pluggedMib = Math.max(
            guest.requestedMib,
            Math.min(guest.pluggedMib, guest.unplugFloorMib),
          );
        }

        const totalMib = guest.baseMib + guest.pluggedMib;

        return {
          pluggedMib: guest.pluggedMib,
          requestedMib: guest.requestedMib,
          ...(guest.staleStats ?? { totalMib, availableMib: totalMib - guest.usedMib }),
          ...(guest.swap?.inMib !== undefined && { swapInMib: guest.swap.inMib }),
          ...(guest.swap?.outMib !== undefined && { swapOutMib: guest.swap.outMib }),
          ...(guest.swap?.majorFaults !== undefined && { majorFaults: guest.swap.majorFaults }),
        };
      },

      // Firecracker's PATCH /hotplug/memory takes whole blocks within the
      // region and answers 400 to anything else
      requestPluggedMib: async (handle: VmHandle, mib: number): Promise<void> => {
        const guest = await readGuest(handle);

        if (!Number.isInteger(mib / BLOCK_MIB) || mib < 0 || mib > guest.regionMib) {
          throw new Error(
            `firecracker PATCH /hotplug/memory: 400 requested size ${String(mib)} MiB is not whole blocks within the region`,
          );
        }

        guest.requestedMib = mib;

        requests.push(mib);
        lostReads.set(handle.vmId, guest.lostReadsAfterRequest);

        if (guest.isAnswerLost) {
          throw new Error('firecracker PATCH /hotplug/memory: no answer within 1000 ms');
        }
      },
    },
  };
}
