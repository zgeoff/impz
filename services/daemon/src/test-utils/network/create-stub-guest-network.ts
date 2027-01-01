import { parseIpv6 } from '@impz/shared/addresses/parse-ipv6';
import { parseSourceAddress } from '@impz/shared/addresses/parse-source-address';
import invariant from 'tiny-invariant';
import { P, match } from 'ts-pattern';
import { parsePrefix64 } from '../../core/drivers/network/derive-guest-ip6';
import {
  countSlots,
  deriveSlotAddress,
  parseSubnet,
} from '../../core/drivers/network/derive-slot-address';
import type { SlotLease } from '../../core/drivers/network/slot-lease';
import type { GuestNetwork } from '../../core/life/leases/types';
import { buildMockSlotLease } from './build-mock-slot-lease';
import { findGuestSlot } from './find-guest-slot';

interface StubGuestNetworkOptions {
  readonly subnet?: string;
}

interface StubGuestNetwork {
  readonly network: Pick<GuestNetwork, 'findLease'>;

  // what the broker takes to read leases
  readonly deps: { readonly findLease: GuestNetwork['findLease'] };

  // the slot's lease goes to retiring, so findLease finds none for it
  readonly retireLease: (slot: number) => void;

  // the slot gets a new open lease of the imp, as after a release and a reuse
  readonly replaceLease: (slot: number, impId: string) => SlotLease;
}

// Every slot of the subnet starts with an open lease of imp-<slot>, on the slot's guest addresses,
// with the leaseId lease-<slot>-0.
export function createStubGuestNetwork(
  options: Readonly<StubGuestNetworkOptions> = {},
): StubGuestNetwork {
  const subnet = parseSubnet(options.subnet ?? '10.66.0.0/16');

  // the slot's IPv6 outside address is its guest address in the prefix
  const prefix6 = parsePrefix64('fd00:1::/64');

  invariant(prefix6);

  const leases = new Map<number, SlotLease>();

  const getLease = (slot: number): SlotLease => {
    const existing = leases.get(slot);

    if (existing !== undefined) {
      return existing;
    }

    const address = deriveSlotAddress(slot, { subnet, portBase: 0, prefix6 });

    const lease = buildMockSlotLease({
      slot,
      impId: `imp-${String(slot)}`,
      leaseId: `lease-${String(slot)}-0`,
      outsideIp: address.guestIp,
      outsideIp6: address.guestIp6,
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

  const findOpenLeaseByAddress = (text: string): SlotLease | null => {
    const address = parseSourceAddress(text);

    if (address === null) {
      return null;
    }

    const ip6 = parseIpv6(address);

    if (ip6 === null) {
      return findOpenLease(findGuestSlot(address, subnet));
    }

    const guestIp = ip6 - prefix6.network;

    const guestSlot =
      guestIp < 0n || guestIp >= 2n ** 32n
        ? null
        : findGuestSlot(toIpv4Text(Number(guestIp)), subnet);

    const lease = findOpenLease(guestSlot);

    return lease?.outsideIp6 === address ? lease : null;
  };

  const network: Pick<GuestNetwork, 'findLease'> = {
    findLease: (by) =>
      match(by)
        .with({ slot: P.number }, (found) => findOpenLease(found.slot))
        .with({ outsideIp: P.any }, (found) => findOpenLeaseByAddress(found.outsideIp ?? ''))
        .with({ leaseId: P.string }, (found) => {
          const slot = Number(
            /^lease-(?<slot>\d+)-/v.exec(found.leaseId)?.groups?.['slot'] ?? Number.NaN,
          );

          const lease = Number.isNaN(slot) ? null : findOpenLease(slot);

          return lease?.leaseId === found.leaseId ? lease : null;
        })
        .exhaustive(),
  };

  return {
    network,
    deps: { findLease: network.findLease },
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

function toIpv4Text(address: number): string {
  return [24, 16, 8, 0].map((shift) => String((address >>> shift) & 0xff)).join('.');
}
