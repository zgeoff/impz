import { createGuestAttribution } from '../../host-net/attribution/create-guest-attribution';
import type { GuestAttribution } from '../../host-net/attribution/types';
import type { GuestNetwork, SlotLease } from '../../host-net/leases/types';
import {
  countSlots,
  deriveSlotAddress,
  findGuestSlot,
  parseSubnet,
} from '../../host-net/net/derive-slot-address';
import { buildMockSlotLease } from './build-mock-slot-lease';

interface StubGuestNetworkOptions {
  readonly subnet?: string;
}

interface StubGuestNetwork {
  readonly network: Pick<GuestNetwork, 'findLease'>;
  readonly attribution: GuestAttribution;

  // what the broker takes to read leases
  readonly deps: {
    readonly attribution: GuestAttribution;
    readonly findLease: GuestNetwork['findLease'];
  };

  // the slot's lease goes to retiring, so findLease finds none for it
  readonly retireLease: (slot: number) => void;

  // the slot gets a new open lease of the imp, as after a release and a reuse
  readonly replaceLease: (slot: number, impId: string) => SlotLease;
}

// Every slot of the subnet starts with an open lease of imp-<slot>, on the slot's guest address,
// with the leaseId lease-<slot>-0.
export function createStubGuestNetwork(
  options: Readonly<StubGuestNetworkOptions> = {},
): StubGuestNetwork {
  const subnet = parseSubnet(options.subnet ?? '10.66.0.0/16');

  const leases = new Map<number, SlotLease>();

  const getLease = (slot: number): SlotLease => {
    const existing = leases.get(slot);

    if (existing !== undefined) {
      return existing;
    }

    const lease = buildMockSlotLease({
      slot,
      impId: `imp-${String(slot)}`,
      leaseId: `lease-${String(slot)}-0`,
      outsideIp: deriveSlotAddress(slot, { subnet, portBase: 0 }).guestIp,
    });

    leases.set(slot, lease);

    return lease;
  };

  const findOpenLease = (slot: number | null): SlotLease | null => {
    if (slot === null || slot < 0 || slot >= countSlots(subnet)) {
      return null;
    }

    const lease = getLease(slot);

    return lease.state === 'open' ? lease : null;
  };

  const network: Pick<GuestNetwork, 'findLease'> = {
    findLease: (by) => {
      if ('slot' in by) {
        return findOpenLease(by.slot);
      }

      if ('outsideIp' in by) {
        return findOpenLease(findGuestSlot(by.outsideIp, subnet));
      }

      const slot = Number(/^lease-(?<slot>\d+)-/v.exec(by.leaseId)?.groups?.['slot'] ?? Number.NaN);
      const lease = Number.isNaN(slot) ? null : findOpenLease(slot);

      return lease?.leaseId === by.leaseId ? lease : null;
    },
  };

  const attribution = createGuestAttribution(() => network);

  return {
    network,
    attribution,
    deps: { attribution, findLease: network.findLease },
    retireLease: (slot) => {
      leases.set(slot, { ...getLease(slot), state: 'retiring' });
    },
    replaceLease: (slot, impId) => {
      const previous = getLease(slot);

      const generation =
        Number(/-(?<generation>\d+)$/v.exec(previous.leaseId)?.groups?.['generation'] ?? 0) + 1;

      const lease: SlotLease = {
        ...previous,
        impId,
        leaseId: `lease-${String(slot)}-${String(generation)}`,
        state: 'open',
      };

      leases.set(slot, lease);

      return lease;
    },
  };
}
